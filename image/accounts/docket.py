"""Docket, the agent's issue tracker: its issues (cards), their comments and history, the owner's notices, the
companions' runs, the owner's companions, the grants that tie a T3 chat to a companion, and the board's settings. This
module is the only writer of all of them (scripts/archcheck.py); the pipeline (pipeline.py), the Linear sync
(linear.py), the companions (mentions.py) and the Docket MCP server (docketmcp.py) change them through it.

One board per agent, so per person: it lives in the agent's own home and the hub reaches it only through the owner's
routes. Cards and comments are JSON documents in SQLite, read over their defaults (CARD, COMMENT), so a document written
by an older version always loads and an unknown field is kept.

Statuses are the board's own, like Linear's workflow states: each has a type (backlog, unstarted, started, completed,
canceled), and six of them carry the pipeline's roles (ROLES: where the agent picks up, works, has the pull request
reviewed, and where done and canceled issues go). A card's `stage` is where its pipeline run stands (STAGES; '' before
any run). `agent`: the agent works the card (Linear's delegate; `persona` names the companion whose role it works in);
`assignee`: the person it is assigned to. `ask`: what the card waits on the owner for, decided from the hub."""

import json
import os
import re
import sqlite3
import threading
import time
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from typing import Any

from util import AGENT_ID, AGENT_OWNER, HOME, read_json, write_atomic

Card = dict[str, Any]
Json = dict[str, Any]
STATE = os.path.join(HOME, '.local', 'state', 'agent', 'docket')
DB = os.path.join(STATE, 'docket.db')
SETTINGS = os.path.join(HOME, '.config', 'agent', 'docket.json')
COMPANIONS = os.path.join(HOME, '.config', 'agent', 'companions.json')
OLD_PERSONAS = os.path.join(HOME, '.config', 'agent', 'docket-personas.json')  # before the MCP tools: migrated once
LIVE_COMPANIONS = os.path.join(HOME, '.agentlab', 'companions.json')  # the host's list of companion containers
SCHEMA = 2

TYPES = ('backlog', 'unstarted', 'started', 'completed', 'canceled')
ROLES = ('backlog', 'ready', 'working', 'review', 'done', 'canceled')
ROLE_TYPE = {'backlog': 'backlog', 'ready': 'unstarted', 'working': 'started', 'review': 'started',
             'done': 'completed', 'canceled': 'canceled'}  # fmt: skip
ROLE_MEANS = {
    'backlog': 'Ideas and later work',
    'ready': 'Clear enough to start: the agent picks up here',
    'working': 'Planned and being built',
    'review': 'A pull request under review',
    'done': 'Merged, or closed',
    'canceled': "Won't be done",
}
DEFAULT_STATUSES: list[Json] = [  # v1's columns, so v1 cards keep their place; Linear's default colours
    {'id': 'backlog', 'name': 'Backlog', 'type': 'backlog', 'color': '#bec2c8', 'position': 0.0, 'role': 'backlog',
     'linear': ''},
    {'id': 'ready', 'name': 'Ready', 'type': 'unstarted', 'color': '#e2e2e2', 'position': 0.0, 'role': 'ready',
     'linear': ''},
    {'id': 'working', 'name': 'Working', 'type': 'started', 'color': '#f2c94c', 'position': 0.0, 'role': 'working',
     'linear': ''},
    {'id': 'review', 'name': 'Review', 'type': 'started', 'color': '#0f783c', 'position': 1.0, 'role': 'review',
     'linear': ''},
    {'id': 'done', 'name': 'Done', 'type': 'completed', 'color': '#5e6ad2', 'position': 0.0, 'role': 'done',
     'linear': ''},
    {'id': 'canceled', 'name': 'Canceled', 'type': 'canceled', 'color': '#95a2b3', 'position': 0.0,
     'role': 'canceled', 'linear': ''},
]  # fmt: skip
PRIORITIES = (0, 1, 2, 3, 4)  # Linear's: 0 none, 1 urgent, 2 high, 3 medium, 4 low
ESTIMATES = {  # the scales Linear offers (tShirt is stored as 1, 2, 3, 5, 8 like Linear)
    'off': (),
    'linear': (1, 2, 3, 4, 5),
    'fibonacci': (1, 2, 3, 5, 8),
    'exponential': (1, 2, 4, 8, 16),
    'tshirt': (1, 2, 3, 5, 8),
}
RELATIONS = ('blocks', 'related', 'duplicate')  # stored on the issue that blocks, or that is the duplicate
REACTIONS = ('👍', '👎', '❤️', '🎉', '😄', '😕', '👀', '🚀')
# The Docket MCP server's tools (docketmcp.py), each the owner enables per companion and for the agent's own chats
READ_TOOLS = ('search_issues', 'get_issue', 'board_info')
TOOLS = (*READ_TOOLS, 'create_issue', 'update_issue', 'move_issue', 'comment', 'react', 'link_issues',
         'create_sub_issue', 'start_work')  # fmt: skip
LEGACY_TOOLS = {'status': 'move_issue', 'priority': 'update_issue', 'labels': 'update_issue',
                'estimate': 'update_issue', 'subissues': 'create_sub_issue', 'relations': 'link_issues'}  # fmt: skip
MODELS = ('default', 'fast')
HANDLE = re.compile(r'^[a-z][a-z0-9_-]{1,29}$')
CONTAINER = re.compile(r'^[a-z0-9][a-z0-9-]{0,28}[a-z0-9]$')  # a companion container's name (names.COMPANION_NAME)
CONNECTOR = re.compile(r'^[a-z][a-z0-9-]{1,30}$')  # connectors.NAME_RE
MENTION = re.compile(r'(?<![\w@/.])@([A-Za-z][\w.-]{0,40})')
HEX = re.compile(r'^#[0-9a-fA-F]{6}$')
DATE = re.compile(r'^\d{4}-\d{2}-\d{2}$')

# A run's stages and the moves between them (the pipeline's machine). blocked: the agent asked the owner something;
# stopped: the owner (or a move out of the status) stopped it; failed: it could not go on.
_SIDE = ('blocked', 'stopped', 'failed')
STAGES: dict[str, tuple[str, ...]] = {
    '': ('queued',),
    'queued': ('planning', 'stopped', 'failed'),
    'planning': ('plan_ok', 'working', *_SIDE),
    'plan_ok': ('working', 'planning', 'stopped', 'failed'),
    'working': ('pr_open', *_SIDE),
    'pr_open': ('reviewing', 'stopped', 'failed'),
    'reviewing': ('fixing', 'merge_ok', *_SIDE),
    'fixing': ('reviewing', *_SIDE),
    'merge_ok': ('merging', 'merged', 'fixing', 'stopped', 'failed'),
    'merging': ('merged', 'merge_ok', 'failed'),
    'merged': ('',),
    'blocked': ('planning', 'working', 'reviewing', 'fixing', 'stopped', 'failed'),
    'stopped': ('queued', ''),
    'failed': ('queued', ''),
}
RUNNING = (
    'queued',
    'planning',
    'plan_ok',
    'working',
    'pr_open',
    'reviewing',
    'fixing',
    'merge_ok',
    'merging',
    'blocked',
)
ROLE_OF_STAGE = {  # the role whose status a stage puts its card in
    'queued': 'working',
    'planning': 'working',
    'plan_ok': 'working',
    'working': 'working',
    'pr_open': 'review',
    'reviewing': 'review',
    'fixing': 'review',
    'merge_ok': 'review',
    'merging': 'review',
    'merged': 'done',
}
ASKS = ('plan', 'merge', 'start', 'stop', 'project')

SETTING_DEFAULTS: dict[str, Any] = {
    'pickup': 'auto',  # auto | ask (each start is a decision) | off (manual Start only)
    'pickup_all': False,  # take any Ready card, not only those assigned to the agent
    'wip': 1,
    'plans': 'risky',  # the owner's OK on plans: always | risky | never
    'merge': 'ask',  # ask | low_risk (merge a clean, green, low-risk PR alone) | never (the owner merges)
    'rounds': 3,
    'linear_team': '',
    'linear_label': '',  # '' : the agent's id
    'linear_comments': True,
    'prefix': '',  # '' : from the agent's id (ADM-12)
    'estimates': 'fibonacci',
    'owner_handle': '',  # '' : from the owner's address
    'statuses': [],  # [] : DEFAULT_STATUSES
    'labels': [],  # [{name, color}]: the board's labels and their colours
    'views': [],  # [{id, name, filters, group, sort, layout}]: the owner's saved views
    'mcp_tools': list(TOOLS),  # the Docket tools of the agent's own chats (a companion's chats have its own)
}
CHOICES = {
    'pickup': ('auto', 'ask', 'off'),
    'plans': ('always', 'risky', 'never'),
    'merge': ('ask', 'low_risk', 'never'),
    'estimates': tuple(ESTIMATES),
}

CARD: Card = {  # every field and its default; a stored card is read over these
    'id': '',
    'number': 0,
    'title': '',
    'body': '',
    'status': 'backlog',
    'position': 0.0,
    'priority': 0,
    'labels': [],
    'project': '',
    'assignee': None,  # {id, name}: a person (the owner is {id: 'owner'}); None: unassigned
    'agent': False,
    'persona': '',  # the companion whose role the agent works it in ('' : the agent itself)
    'estimate': None,
    'due': '',  # YYYY-MM-DD
    'parent': '',
    'relations': [],  # [{id, type, to}]: this issue blocks / is related to / duplicates `to`
    'author': '',  # who wrote it ('' : the owner)
    'author_owner': True,
    'origin': 'hub',  # hub | linear | agent (proposed by the agent: lands in Backlog) | companion
    'stage': '',
    'blocked_from': '',
    'ask': None,  # {kind, text, at, yes, no, merge_at}
    'note': '',  # one line on where it stands ("Merge it on GitHub", "Linear: not synced")
    'risk': '',
    'reasons': [],
    'plan': [],  # [{text, done}]
    'touches': [],
    'approved_text': '',  # a colleague's card runs on the text the owner approved
    'attempt': 0,
    'thread': '',
    'review_thread': '',
    'branch': '',
    'worktree': '',
    'pr': '',
    'pr_url': '',
    'verdict': '',
    'rounds': 0,
    'ci': '',
    'live': 0.0,  # the run's last sign of life
    'chat_open': False,  # a chat of this card may still run: stopped and failed runs stop it once
    'reminded': '',  # the hand-over the pipeline reminded the chat of (once per step and attempt)
    'attached': '',  # the line Linear's attachment shows now
    'review_by': '',  # who reviews this attempt: companion (as its GitHub App) | agent (its own review chat)
    'review_asked': 0.0,  # when the companion was handed the review
    'merge_asked': 0.0,  # when the companion was handed the merge
    'linear_wanted': False,  # made on the hub with "Also in Linear": the sync creates the issue
    'linear_id': '',
    'linear_key': '',
    'linear_url': '',
    'linear_state': '',
    'linear_seen': '',
    'linear_branch': '',
    'linear_relations': {},  # {Linear relation id: [type, related Linear issue id]} as Linear last had them
    'pending': {},  # {field: [value, at]}: our changes Linear has not confirmed yet
    'sync': {'state': 'ok', 'note': '', 'tries': 0, 'next': 0.0},
    'created': 0.0,
    'updated': 0.0,
    'entered': 0.0,
    'archived': False,
}
COMMENT: Json = {
    'id': '',
    'card': '',
    'parent': '',  # the thread's first comment ('' : it starts a thread); one level, like Linear
    'body': '',
    'author': {'kind': 'owner', 'id': 'owner', 'name': ''},  # kind: owner | person | persona | agent
    'created': 0.0,
    'edited': 0.0,
    'deleted': False,
    'reactions': {},  # {emoji: [{id, name, linear}]}
    'mentions': [],  # the handles it mentions
    'local': False,  # only in Docket: a companion's or the agent's words go to Linear on the owner's OK
    'run': '',  # the companion run that wrote it, or that it asked for
    'linear_id': '',
    'pending': '',  # create | update | delete: what Linear has not taken yet
    'sync_note': '',
    'reacts': False,  # the owner's reactions changed and wait to be pushed
    'gone': [],  # the Linear ids of the owner's reactions taken back, to delete there
}

_lock = threading.RLock()
_listeners: list[Callable[[Card, str, str], None]] = []  # fn(card, why, by) after a change: the sync queues it
_comment_listeners: list[Callable[[Json, str, str], None]] = []  # fn(comment, why, by)


class DocketError(ValueError):
    """A change the board refuses; its text is shown to the owner."""


def on_change(fn: Callable[[Card, str, str], None]) -> Callable[[Card, str, str], None]:
    _listeners.append(fn)
    return fn


def on_comment(fn: Callable[[Json, str, str], None]) -> Callable[[Json, str, str], None]:
    _comment_listeners.append(fn)
    return fn


@contextmanager
def _db() -> Iterator[sqlite3.Connection]:
    os.makedirs(STATE, exist_ok=True)
    conn = sqlite3.connect(DB, timeout=10)
    try:
        conn.execute('create table if not exists cards (id text primary key, data text not null, updated real)')
        conn.execute(
            'create table if not exists card_log (id integer primary key, card text not null, at real not null,'
            ' kind text not null, by text not null, from_ text, to_ text, detail text)'
        )
        conn.execute('create index if not exists card_log_card on card_log (card, at)')
        conn.execute(
            'create table if not exists comments (id text primary key, card text not null, data text not null,'
            ' created real not null)'
        )
        conn.execute('create index if not exists comments_card on comments (card, created)')
        conn.execute(
            'create table if not exists notices (id integer primary key, card text not null, at real not null,'
            ' kind text not null, comment text, who text, read integer not null default 0)'
        )
        conn.execute('create table if not exists runs (id text primary key, card text not null, data text not null)')
        conn.execute('create table if not exists grants (thread text primary key, companion text not null, at real)')
        conn.execute('create table if not exists meta (key text primary key, value text)')
        with conn:
            _migrate(conn)
            yield conn
    finally:
        conn.close()


def _migrate(conn: sqlite3.Connection) -> None:
    """v1 -> v2, once: a card's column becomes its status (the default statuses keep v1's ids) and every card gets
    its number, in the order they were made."""
    row = conn.execute("select value from meta where key = 'schema'").fetchone()
    if row and int(row[0]) >= SCHEMA:
        return
    docs = [json.loads(d) for (d,) in conn.execute('select data from cards')]
    n = 0
    for doc in sorted(docs, key=lambda d: (d.get('created') or 0, d['id'])):
        if 'column' in doc and 'status' not in doc:
            doc['status'] = doc.pop('column')
        if not doc.get('number'):
            n += 1
            doc['number'] = n
        else:
            n = max(n, int(doc['number']))
        conn.execute('update cards set data = ? where id = ?', (json.dumps(doc, ensure_ascii=False), doc['id']))
    conn.execute("insert or replace into meta (key, value) values ('number', ?)", (str(n),))
    conn.execute("insert or replace into meta (key, value) values ('schema', ?)", (str(SCHEMA),))


def _fresh(defaults: Json, stored: Json) -> Json:
    """A stored document over its defaults (fresh copies of the lists and dicts)."""
    doc = json.loads(json.dumps(defaults))
    doc.update(stored)
    return doc


def _read(data: str) -> Card:
    return _fresh(CARD, json.loads(data))


def cards(include_archived: bool = False) -> list[Card]:
    with _lock, _db() as conn:
        rows = [_read(d) for (d,) in conn.execute('select data from cards')]
    return [c for c in rows if include_archived or not c['archived']]


def get(card_id: str) -> Card | None:
    with _lock, _db() as conn:
        row = conn.execute('select data from cards where id = ?', (card_id,)).fetchone()
    return _read(row[0]) if row else None


def must(card_id: str) -> Card:
    """A card by id, or by its identifier (the hub's addresses use either)."""
    card = get(card_id) or (find(card_id) if '-' in card_id and len(card_id) < 20 else None)
    if card is None:
        raise DocketError('No such issue.')
    return card


def by_linear(linear_id: str) -> Card | None:
    return next((c for c in cards(True) if c['linear_id'] == linear_id), None)


def find(ref: str) -> Card | None:
    """A card by its id or its identifier (ENG-12, ADM-3), case aside."""
    ref = ref.strip()
    found = get(ref)
    if found:
        return found
    return next((c for c in cards(True) if identifier(c).lower() == ref.lower()), None)


def save(card: Card, now: float | None = None) -> Card:
    card['updated'] = now or time.time()
    with _lock, _db() as conn:
        conn.execute(
            'insert into cards (id, data, updated) values (?, ?, ?)'
            ' on conflict(id) do update set data = excluded.data, updated = excluded.updated',
            (card['id'], json.dumps(card, ensure_ascii=False), card['updated']),
        )
    return card


def log(card: Card, kind: str, by: str, frm: str = '', to: str = '', detail: str = '') -> None:
    """One line of the card's history (append-only): moves, edits, stages, sync, conflicts, decisions."""
    with _lock, _db() as conn:
        conn.execute(
            'insert into card_log (card, at, kind, by, from_, to_, detail) values (?, ?, ?, ?, ?, ?, ?)',
            (card['id'], time.time(), kind, by, frm, to, detail[:2000]),
        )


def history(card_id: str, limit: int = 300) -> list[Json]:
    with _lock, _db() as conn:
        rows = conn.execute(
            'select at, kind, by, from_, to_, detail from card_log where card = ? order by at desc, id desc limit ?',
            (card_id, limit),
        ).fetchall()
    return [dict(zip(('at', 'kind', 'by', 'from', 'to', 'detail'), r, strict=True)) for r in rows]


def _changed(card: Card, why: str, by: str) -> None:
    for fn in _listeners:
        fn(card, why, by)


def _next_number() -> int:
    with _lock, _db() as conn:
        row = conn.execute("select value from meta where key = 'number'").fetchone()
        n = int(row[0]) + 1 if row else 1
        conn.execute("insert or replace into meta (key, value) values ('number', ?)", (str(n),))
    return n


def prefix() -> str:
    """The prefix of the board's own identifiers: the owner's choice, else the agent's id (ADM-12)."""
    return settings()['prefix'] or (re.sub(r'[^A-Za-z0-9]', '', AGENT_ID).upper()[:3] or 'DK')


def identifier(card: Card) -> str:
    """ENG-123 for an issue Linear has, else the board's own (ADM-12)."""
    return str(card['linear_key'] or f'{prefix()}-{card["number"]}')


# --- settings -------------------------------------------------------------------------------------------------------


def settings() -> dict[str, Any]:
    """The board's settings over their defaults; a value that is not allowed reads as its default."""
    stored = read_json(SETTINGS, {})
    out = json.loads(json.dumps(SETTING_DEFAULTS))
    if isinstance(stored, dict):
        for k, v in stored.items():
            if k in out and _valid(k, v):
                out[k] = v
    if not out['statuses']:
        out['statuses'] = json.loads(json.dumps(DEFAULT_STATUSES))
    return out


def _valid(key: str, value: Any) -> bool:
    if key in CHOICES:
        return value in CHOICES[key]
    if key in ('wip', 'rounds'):
        return isinstance(value, int) and not isinstance(value, bool) and 1 <= value <= 10
    if key in ('pickup_all', 'linear_comments'):
        return isinstance(value, bool)
    if key == 'linear_team':
        return isinstance(value, str) and len(value) <= 20 and (value == '' or value.replace('-', '').isalnum())
    if key == 'linear_label':
        return isinstance(value, str) and len(value) <= 60 and '\n' not in value
    if key == 'prefix':
        return isinstance(value, str) and (value == '' or re.fullmatch(r'[A-Z][A-Z0-9]{0,4}', value) is not None)
    if key == 'owner_handle':
        return isinstance(value, str) and (value == '' or HANDLE.match(value) is not None)
    if key == 'statuses':
        return isinstance(value, list) and (value == [] or _statuses_ok(value))
    if key == 'labels':
        return isinstance(value, list) and all(
            isinstance(lb, dict) and isinstance(lb.get('name'), str) and HEX.match(str(lb.get('color'))) for lb in value
        )
    if key == 'views':
        return isinstance(value, list) and all(isinstance(v, dict) and v.get('id') and v.get('name') for v in value)
    if key == 'mcp_tools':
        return isinstance(value, list) and all(t in TOOLS for t in value)
    return False


def set_settings(values: dict[str, Any]) -> dict[str, Any]:
    stored = read_json(SETTINGS, {})
    stored = stored if isinstance(stored, dict) else {}
    for k, v in values.items():
        if k not in SETTING_DEFAULTS:
            raise DocketError(f'Unknown setting: {k}')
        if not _valid(k, v):
            raise DocketError(f'Not a valid value for {k}.')
        stored[k] = v
    write_atomic(SETTINGS, json.dumps(stored, indent=1, ensure_ascii=False) + '\n')
    return settings()


def label(agent_id: str) -> str:
    """The Linear label that assigns an issue to this agent: the owner's choice, else the agent's id."""
    return settings()['linear_label'] or agent_id


def owner_handle() -> str:
    """How the owner is @mentioned: their choice, else their address's name (radwan for radwan@...)."""
    own = settings()['owner_handle']
    if own:
        return str(own)
    name = re.sub(r'[^a-z0-9_-]', '', AGENT_OWNER.split('@')[0].lower())
    return name if HANDLE.match(name or '') else 'owner'


# --- statuses -------------------------------------------------------------------------------------------------------


def _statuses_ok(rows: list[Any]) -> bool:
    try:
        _check_statuses(rows)
    except DocketError:
        return False
    return True


def _check_statuses(rows: list[Any]) -> list[Json]:
    """The statuses as kept, checked: unique ids and names, a known type, a colour, and each role exactly once on a
    status of the role's type."""
    out: list[Json] = []
    for r in rows:
        if not isinstance(r, dict):
            raise DocketError('A status is {id, name, type, color}.')
        name = ' '.join(str(r.get('name') or '').split())[:40]
        sid = str(r.get('id') or '') or re.sub(r'[^a-z0-9]+', '-', name.lower()).strip('-') or uuid.uuid4().hex[:8]
        kind, color, role = r.get('type'), str(r.get('color') or '#bec2c8'), str(r.get('role') or '')
        if not name or kind not in TYPES or not HEX.match(color) or not re.fullmatch(r'[\w-]{1,40}', sid):
            raise DocketError(f'"{name or sid}" needs a name, a type and a colour.')
        if role and (role not in ROLES or ROLE_TYPE[role] != kind):
            raise DocketError(f'{name}: a {kind} status cannot be where the agent {role}s.')
        out.append({'id': sid, 'name': name, 'type': kind, 'color': color, 'position': float(len(out)),
                    'role': role, 'linear': str(r.get('linear') or '')})  # fmt: skip
    if len({s['id'] for s in out}) != len(out) or len({s['name'].lower() for s in out}) != len(out):
        raise DocketError('Two statuses share a name.')
    for role in ROLES:
        if sum(s['role'] == role for s in out) != 1:
            raise DocketError(f'One status must be where the agent {_ROLE_WORD[role]}.')
    return out


_ROLE_WORD = {'backlog': 'files later work', 'ready': 'picks up', 'working': 'works', 'review': 'has PRs reviewed',
              'done': 'puts done work', 'canceled': 'puts canceled work'}  # fmt: skip


def statuses() -> list[Json]:
    """The board's statuses in Linear's order: by type, then position."""
    return sorted(settings()['statuses'], key=lambda s: (TYPES.index(s['type']), s['position'], s['name']))


def status(status_id: str) -> Json | None:
    return next((s for s in statuses() if s['id'] == status_id), None)


def role_status(role: str) -> str:
    """The status that carries a pipeline role (ROLES)."""
    return next(s['id'] for s in statuses() if s['role'] == role)


def role_of(status_id: str) -> str:
    found = status(status_id)
    return str(found['role']) if found else ''


def type_of(status_id: str) -> str:
    found = status(status_id)
    return str(found['type']) if found else 'backlog'


def status_name(status_id: str) -> str:
    found = status(status_id)
    return str(found['name']) if found else status_id


def set_statuses(rows: list[Any], by: str) -> list[Json]:
    """Replace the board's statuses; a card in a status that went moves to the status of the same type (the role's
    one when there is one)."""
    with _lock:
        new = _check_statuses(rows)
        ids = {s['id'] for s in new}
        old = {s['id']: s for s in statuses()}
        set_settings({'statuses': new})
        for card in cards(True):
            if card['status'] in ids:
                continue
            gone = old.get(card['status']) or {'type': 'backlog', 'role': ''}
            to = next((s['id'] for s in new if gone['role'] and s['role'] == gone['role']), None) or next(
                (s['id'] for s in new if s['type'] == gone['type']), role_status('backlog')
            )
            log(card, 'moved', by, card['status'], to, 'its status was removed')
            card['status'] = to
            save(card)
    return statuses()


# --- companions: the owner's, one record each (Docket calls them personas) --------------------------------------------
# A companion is a name, an @handle, a role and prompt, a model, its Docket tools (enforced by docketmcp.py), the
# agent's connectors it may use, and optionally chat apps: then `container` names its bot on the cluster, whose apps
# the host keeps (LIVE_COMPANIONS). Without apps it is only T3 chats on this agent, asked by @mention. The hub, the
# `companion` command and the /companion skill all edit this one record, through the Accounts app.


PERSONA: Json = {'id': '', 'name': '', 'handle': '', 'role': '', 'prompt': '', 'model': 'default', 'tools': [],
                 'connectors': [], 'color': '#5e6ad2', 'container': '', 'created': 0.0}  # fmt: skip


def personas() -> list[Json]:
    if not os.path.exists(COMPANIONS) and os.path.exists(OLD_PERSONAS):
        _migrate_personas()
    stored = read_json(COMPANIONS, [])
    return [_fresh(PERSONA, p) for p in stored if isinstance(p, dict)] if isinstance(stored, list) else []


def _migrate_personas() -> None:
    """The personas from before the MCP tools, once (the old file stays, unread): each old tool becomes the MCP tool
    that makes that change, and each gets the read tools (it read the issue from its prompt before)."""
    with _lock:
        old = read_json(OLD_PERSONAS, [])
        rows = [{**p, 'tools': [t for t in TOOLS if t in upgraded([*READ_TOOLS, *(p.get('tools') or [])])]}
                for p in (old if isinstance(old, list) else []) if isinstance(p, dict)]  # fmt: skip
        write_atomic(COMPANIONS, json.dumps(rows, indent=1, ensure_ascii=False) + '\n')


def upgraded(tools: list[Any]) -> list[Any]:
    """Tool names with the old after-the-fact ones (LEGACY_TOOLS) as the MCP tools that make the same change."""
    return [LEGACY_TOOLS.get(t, t) if isinstance(t, str) else t for t in tools]


def persona(ref: str) -> Json | None:
    ref = ref.lower()
    return next((p for p in personas() if p['id'] == ref or p['handle'] == ref), None)


def persona_of_container(name: str) -> Json | None:
    """The record of the companion whose bot is container `name`."""
    return next((p for p in personas() if name and p['container'] == name), None)


def save_persona(values: Json) -> Json:
    """Add or change a companion -> it as kept. The handle is how it is @mentioned: unique, and never the agent's
    or the owner's."""
    with _lock:
        rows = personas()
        pid = str(values.get('id') or '')
        old = next((p for p in rows if p['id'] == pid), None) if pid else None
        p = _fresh(PERSONA, old or {'id': uuid.uuid4().hex[:12], 'created': time.time()})
        name = ' '.join(str(values.get('name', p['name'])).split())[:40]
        handle = str(values.get('handle') or p['handle'] or name).lower().replace(' ', '-')
        handle = re.sub(r'[^a-z0-9_-]', '', handle)[:30]
        if not name:
            raise DocketError('Give the companion a name.')
        if not HANDLE.match(handle):
            raise DocketError('A handle is 2 to 30 letters, digits, - or _, starting with a letter.')
        taken = {q['handle'] for q in rows if q['id'] != p['id']} | {AGENT_ID.lower(), owner_handle()}
        if handle in taken:
            raise DocketError(f'@{handle} is taken.')
        tools = values.get('tools', p['tools'])
        if isinstance(tools, list) and any(isinstance(t, str) and t in LEGACY_TOOLS for t in tools):  # an old screen
            tools = [*READ_TOOLS, *upgraded(tools)]
        if not isinstance(tools, list) or any(t not in TOOLS for t in tools):
            raise DocketError('Unknown tool.')
        connectors = values.get('connectors', p['connectors'])
        if not isinstance(connectors, list) or not all(isinstance(c, str) and CONNECTOR.match(c) for c in connectors):
            raise DocketError('Unknown connector.')
        container = str(values.get('container', p['container']) or '')
        if container and (not CONTAINER.match(container) or any(
                q['container'] == container for q in rows if q['id'] != p['id'])):  # fmt: skip
            raise DocketError('Not a companion bot of yours, or another companion has it.')
        model = values.get('model', p['model'])
        if model not in MODELS:
            raise DocketError('The model is default or fast.')
        color = str(values.get('color', p['color']))
        if not HEX.match(color):
            raise DocketError('Not a colour.')
        p.update(name=name, handle=handle, role=' '.join(str(values.get('role', p['role'])).split())[:120],
                 prompt=str(values.get('prompt', p['prompt']))[:8000], model=model,
                 tools=[t for t in TOOLS if t in tools], connectors=sorted(set(connectors)), color=color,
                 container=container)  # fmt: skip
        rows = [p if q['id'] == p['id'] else q for q in rows] if old else [*rows, p]
        write_atomic(COMPANIONS, json.dumps(rows, indent=1, ensure_ascii=False) + '\n')
    return p


def delete_persona(pid: str) -> None:
    with _lock:
        rows = personas()
        if not any(p['id'] == pid for p in rows):
            raise DocketError('No such companion.')
        write_atomic(COMPANIONS, json.dumps([p for p in rows if p['id'] != pid], indent=1, ensure_ascii=False) + '\n')


def live_apps() -> dict[str, list[str]]:
    """{container: its chat apps, home app first}, from the host's list of this agent's companion bots."""
    live = read_json(LIVE_COMPANIONS, [])
    live = live.get('companions', []) if isinstance(live, dict) else live
    out: dict[str, list[str]] = {}
    for x in live if isinstance(live, list) else []:
        name = x.get('name', '') if isinstance(x, dict) else str(x)
        if CONTAINER.match(name):
            out[name] = [str(a) for a in (x.get('apps') if isinstance(x, dict) else None) or ['slack']]
    return out


def agent_self() -> Json:
    """The agent as a companion: it answers to its own id, with the owner's tools for its own chats."""
    return {**PERSONA, 'id': 'agent', 'name': AGENT_ID, 'handle': AGENT_ID.lower(), 'tools': settings()['mcp_tools']}


def who_is(ref: str) -> Json | None:
    """A companion by handle or id, or the agent itself (its id, or 'agent')."""
    if ref in (AGENT_ID.lower(), 'agent'):
        return agent_self()
    return persona(ref)


def author_of(p: Json) -> Json:
    """A companion's (or the agent's) comments are signed with this."""
    if p['id'] == 'agent':
        return {'kind': 'agent', 'id': AGENT_ID, 'name': AGENT_ID}
    return {'kind': 'persona', 'id': p['id'], 'name': p['name']}


# --- grants: which companion a T3 chat speaks for, so the MCP server gives it that companion's tools ------------------


GRANT_WAIT_S = 20.0  # below Claude Code's MCP start timeout
_starting = threading.Condition()
_pending = 0


@contextmanager
def granting() -> Iterator[None]:
    """Around starting a companion's chat: until its grant is kept, a chat with no grant waits (grant_of), so the new
    chat never sees the agent's own tools first."""
    global _pending
    with _starting:
        _pending += 1
    try:
        yield
    finally:
        with _starting:
            _pending -= 1
            _starting.notify_all()


def grant(thread: str, companion_id: str) -> None:
    """T3 chat `thread` speaks for the companion, for good (a reply in its thread goes on in the same chat)."""
    with _lock, _db() as conn:
        conn.execute('insert or replace into grants (thread, companion, at) values (?, ?, ?)',
                     (thread, companion_id, time.time()))  # fmt: skip


def _grant(thread: str) -> str | None:
    with _lock, _db() as conn:
        row = conn.execute('select companion from grants where thread = ?', (thread,)).fetchone()
    return str(row[0]) if row else None


def grant_of(thread: str) -> str | None:
    """The companion id chat `thread` speaks for; '' for the agent's own chats; None while a companion's chat is still
    starting past GRANT_WAIT_S (the caller gets no tools)."""
    found = _grant(thread) if thread else None
    if found is None and thread:
        with _starting:
            if not _starting.wait_for(lambda: _pending == 0, GRANT_WAIT_S):
                return _grant(thread)
        found = _grant(thread)
    return found or ''


# --- positions ------------------------------------------------------------------------------------------------------


def _status_cards(status_id: str, skip: str = '') -> list[Card]:
    return sorted(
        (c for c in cards() if c['status'] == status_id and c['id'] != skip),
        key=lambda c: (c['position'], c['created']),
    )


def position_before(status_id: str, before: str | None, skip: str = '') -> float:
    """A position in `status_id` just before card `before` (None: at the end). Positions are floats, like Linear's
    sortOrder, so they map onto each other; a gap too small to split renumbers the status."""
    peers = _status_cards(status_id, skip)
    ids = [c['id'] for c in peers]
    if before is None or before not in ids:
        return (peers[-1]['position'] + 1.0) if peers else 1.0
    i = ids.index(before)
    hi = peers[i]['position']
    lo = peers[i - 1]['position'] if i else hi - 2.0
    if hi - lo < 1e-6:
        for n, c in enumerate(peers, 1):
            c['position'] = float(n)
            save(c)
        return position_before(status_id, before, skip)
    return (lo + hi) / 2


# --- changes ----------------------------------------------------------------------------------------------------------


def new_card(title: str, *, by: str, status: str = '', body: str = '', **fields: Any) -> Card:
    title = ' '.join(str(title).split())[:300]
    if not title:
        raise DocketError('Give the issue a title.')
    status = status or role_status('backlog')
    if status_of(status) is None:
        raise DocketError('Not a status.')
    now = time.time()
    card = json.loads(json.dumps(CARD))
    with _lock:
        for key in ('priority', 'labels', 'assignee', 'estimate', 'due', 'parent', 'project', 'persona'):
            if key in fields:
                fields[key] = _edited(key, fields[key], card)
        card.update(fields)
        card.update({'id': fields.get('id') or str(uuid.uuid4()), 'title': title, 'body': str(body)[:50000],
                     'status': status, 'created': now, 'entered': now, 'number': _next_number()})  # fmt: skip
        if 'assignee' not in fields and by == 'owner':
            card['assignee'] = {'id': 'owner', 'name': ''}
        card['position'] = position_before(status, None)
        save(card, now)
        log(card, 'created', by, to=status, detail=title)
    _changed(card, 'created', by)
    return card


def status_of(status_id: str) -> Json | None:
    return status(status_id)


EDITABLE = ('title', 'body', 'priority', 'project', 'labels', 'assignee', 'estimate', 'due', 'parent', 'persona')


def edit(card_id: str, values: dict[str, Any], by: str) -> Card:
    """An edit of the card's own fields (EDITABLE). Linear owns the content of a linked card: the edit is pushed,
    and Linear's answer wins if both changed."""
    with _lock:
        card = must(card_id)
        changed = []
        for key, raw in values.items():
            value = _edited(key, raw, card)
            if card[key] != value:
                log(card, 'edited', by, said(card[key]), said(value), key)
                card[key] = value
                changed.append(key)
        if not changed:
            return card
        save(card)
    _changed(card, 'edited:' + ','.join(changed), by)
    return card


def said(value: Any) -> str:
    """A field's value as one line of the history."""
    if isinstance(value, dict):
        return str(value.get('name') or value.get('id') or '')[:200]
    if isinstance(value, list):
        return ', '.join(str(v) for v in value)[:200]
    return '' if value is None else str(value)[:200]


def _edited(key: str, value: Any, card: Card) -> Any:
    """An edited field's value as the card keeps it; DocketError when it can't be."""
    if key == 'title':
        title = ' '.join(str(value).split())[:300]
        if not title:
            raise DocketError('An issue needs a title.')
        return title
    if key == 'body':
        return str(value or '')[:50000]
    if key == 'priority':
        if value not in PRIORITIES or isinstance(value, bool):
            raise DocketError('Priority is 0 (none) to 4 (low).')
        return value
    if key == 'project':
        return str(value or '')[:200]
    if key == 'labels':
        if not isinstance(value, list):
            raise DocketError('Labels are a list.')
        kept: dict[str, str] = {}  # one per name, case aside: the first spelling
        for v in value:
            name = ' '.join(str(v).split())[:60]
            if name:
                kept.setdefault(name.lower(), name)
        return sorted(kept.values(), key=str.lower)[:30]
    if key == 'assignee':
        if value in (None, ''):
            return None
        if not isinstance(value, dict) or not value.get('id'):
            raise DocketError('Assign it to a person.')
        return {'id': str(value['id'])[:80], 'name': str(value.get('name') or '')[:80]}
    if key == 'estimate':
        if value is None:
            return None
        scale = ESTIMATES[settings()['estimates']]
        if value not in scale and value != 0:
            raise DocketError(f'An estimate is one of {", ".join(map(str, scale)) or "nothing (estimates are off)"}.')
        return value
    if key == 'due':
        value = str(value or '')
        if value and not DATE.match(value):
            raise DocketError('A due date is YYYY-MM-DD.')
        return value
    if key == 'parent':
        value = str(value or '')
        if not value:
            return ''
        if value == card['id'] or get(value) is None:
            raise DocketError('Not an issue it can be under.')
        up, seen = value, set()
        while up and up not in seen:  # no loops: a card is never under its own sub-issue
            if up == card['id']:
                raise DocketError('That issue is under this one.')
            seen.add(up)
            up = (get(up) or {}).get('parent', '')
        return value
    if key == 'persona':
        value = str(value or '')
        if value and persona(value) is None:
            raise DocketError('No such companion.')
        return (persona(value) or {}).get('id', '')
    raise DocketError(f'{key} cannot be edited.')


def move(card_id: str, status_id: str, by: str, before: str | None = None) -> Card:
    """Move a card to `status_id` (before card `before`, or at the end). The pipeline's own moves come through
    set_stage; a person's move of a running card out of its status stops the run (the pipeline sees `stopped`)."""
    if status(status_id) is None:
        raise DocketError('Not a status.')
    with _lock:
        card = must(card_id)
        old = card['status']
        card['position'] = position_before(status_id, before, skip=card_id)
        if old != status_id:
            card['status'], card['entered'] = status_id, time.time()
            log(card, 'moved', by, old, status_id)
            role = role_of(status_id)
            if card['stage'] in RUNNING and ROLE_OF_STAGE.get(card['stage']) != role and by != 'pipeline':
                _to(card, 'stopped', by, f'moved to {status_name(status_id)}')
            elif role in ('ready', 'backlog') and card['stage'] in ('stopped', 'failed', 'merged'):
                _to(card, '', by, 'moved back')
        else:
            log(card, 'reordered', by, detail=status_id)
        save(card)
    _changed(card, 'moved' if old != status_id else 'reordered', by)
    return card


def assign(card_id: str, on: bool, by: str, persona_id: str = '') -> Card:
    """Assign the card to the agent (it may pick it up; in a companion's role with `persona_id`) or take it back.
    Taking back a running card asks the owner whether to stop it; the run goes on until they say."""
    with _lock:
        card = must(card_id)
        pid = _edited('persona', persona_id, card) if on else ''
        if card['agent'] == on and card['persona'] == pid:
            return card
        card['agent'], card['persona'] = on, pid
        log(card, 'assigned' if on else 'unassigned', by, detail=(persona(pid) or {}).get('name', ''))
        if not on and card['stage'] in RUNNING and by != 'owner-stop':
            ask(card, 'stop', 'You took it off the agent while it works on it. Stop the run?', 'Stop it',
                'Let it finish')  # fmt: skip
        elif on and card['ask'] and card['ask']['kind'] == 'stop':
            card['ask'] = None
        save(card)
    _changed(card, 'assigned', by)
    return card


def archive(card_id: str, by: str) -> Card:
    with _lock:
        card = must(card_id)
        if card['stage'] in RUNNING:
            _to(card, 'stopped', by, 'archived')
        card['archived'] = True
        card['ask'] = None
        log(card, 'archived', by)
        save(card)
    _changed(card, 'archived', by)
    return card


def relate(card_id: str, kind: str, other: str, by: str) -> Card:
    """A relation, as Linear has them: blocks / blocked_by / related / duplicate (this one duplicates `other`).
    blocked_by is kept as `other` blocks this one."""
    if kind not in (*RELATIONS, 'blocked_by'):
        raise DocketError('A relation is blocks, blocked by, related or duplicate.')
    with _lock:
        if other == card_id or get(other) is None:
            raise DocketError('Pick another issue.')
        src, to = (other, card_id) if kind == 'blocked_by' else (card_id, other)
        kind = 'blocks' if kind == 'blocked_by' else kind
        card = must(src)
        pair = {(r['type'], r['to']) for r in card['relations']}
        back = must(to)
        if (kind, to) in pair or (
            kind == 'related' and ('related', src) in {(r['type'], r['to']) for r in back['relations']}
        ):
            return must(card_id)
        card['relations'] = [*card['relations'], {'id': uuid.uuid4().hex[:12], 'type': kind, 'to': to}]
        log(card, 'related', by, kind, to)
        save(card)
    _changed(card, 'related', by)
    return must(card_id)


def unrelate(card_id: str, relation_id: str, by: str) -> Card:
    with _lock:
        card = must(card_id)
        holder = next((c for c in cards(True) if any(r['id'] == relation_id for r in c['relations'])), None)
        gone = next((r for r in (holder or {}).get('relations', []) if r['id'] == relation_id), None)
        if holder is None or gone is None or card['id'] not in (holder['id'], gone['to']):
            raise DocketError('No such relation.')
        holder['relations'] = [r for r in holder['relations'] if r['id'] != relation_id]
        log(holder, 'unrelated', by, gone['type'], gone['to'])
        save(holder)
    _changed(holder, 'related', by)
    return must(card_id)


def relations_of(card: Card, every: list[Card]) -> list[Json]:
    """The card's relations as Linear shows them, both ways: blocks, blocked_by, related, duplicate (of),
    duplicated_by."""
    out = [{'id': r['id'], 'type': r['type'], 'card': r['to']} for r in card['relations']]
    for other in every:
        for r in other['relations']:
            if r['to'] == card['id']:
                kind = {'blocks': 'blocked_by', 'duplicate': 'duplicated_by'}.get(r['type'], r['type'])
                out.append({'id': r['id'], 'type': kind, 'card': other['id']})
    return out


def set_stage(card: Card, stage: str, by: str = 'pipeline', detail: str = '') -> Card:
    """Move the card's run to `stage` (only along STAGES); its status follows the stage."""
    with _lock:
        _to(card, stage, by, detail)
        role = ROLE_OF_STAGE.get(stage)
        target = role_status(role) if role else ''
        if target and card['status'] != target:
            old = card['status']
            card['status'], card['entered'] = target, time.time()
            card['position'] = position_before(target, None, skip=card['id'])
            log(card, 'moved', by, old, target)
            save(card)
            _changed(card, 'moved', by)
        else:
            save(card)
    return card


def _to(card: Card, stage: str, by: str, detail: str = '') -> None:
    old = card['stage']
    if stage not in STAGES.get(old, ()):
        raise DocketError(f'An issue cannot go from {old or "idle"} to {stage or "idle"}.')
    if stage == 'blocked':
        card['blocked_from'] = old
    card['stage'] = stage
    card['live'] = time.time()
    if stage in ('stopped', 'failed', 'merged', '') and card['ask'] and card['ask']['kind'] != 'start':
        card['ask'] = None
    log(card, 'stage', by, old, stage, detail)


def ask(card: Card, kind: str, text: str, yes: str, no: str) -> None:
    """The card waits on the owner for `kind` (ASKS). Caller saves."""
    if kind not in ASKS:
        raise DocketError(f'Unknown decision {kind}')
    card['ask'] = {'kind': kind, 'text': text[:4000], 'at': time.time(), 'yes': yes, 'no': no, 'merge_at': 0.0}
    log(card, 'asked', 'pipeline', detail=f'{kind}: {text[:300]}')


def update(card: Card, **fields: Any) -> Card:
    """The pipeline's or the sync's own fields (never the stage or the status: set_stage and move)."""
    if {'stage', 'status', 'id'} & fields.keys():
        raise DocketError('stage and status change through set_stage and move')
    with _lock:
        card.update(fields)
        save(card)
    return card


# --- comments -------------------------------------------------------------------------------------------------------


def _read_comment(data: str) -> Json:
    return _fresh(COMMENT, json.loads(data))


def comments(card_id: str, include_deleted: bool = False) -> list[Json]:
    with _lock, _db() as conn:
        rows = [_read_comment(d) for (d,) in conn.execute(
            'select data from comments where card = ? order by created, id', (card_id,))]  # fmt: skip
    return [c for c in rows if include_deleted or not c['deleted']]


def all_comments() -> list[Json]:
    with _lock, _db() as conn:
        return [_read_comment(d) for (d,) in conn.execute('select data from comments order by created')]


def comment_get(comment_id: str) -> Json | None:
    with _lock, _db() as conn:
        row = conn.execute('select data from comments where id = ?', (comment_id,)).fetchone()
    return _read_comment(row[0]) if row else None


def comment_by_linear(linear_id: str) -> Json | None:
    with _lock, _db() as conn:
        rows = [_read_comment(d) for (d,) in conn.execute('select data from comments')]
    return next((c for c in rows if c['linear_id'] == linear_id), None)


def comment_save(c: Json) -> Json:
    with _lock, _db() as conn:
        conn.execute(
            'insert into comments (id, card, data, created) values (?, ?, ?, ?)'
            ' on conflict(id) do update set data = excluded.data',
            (c['id'], c['card'], json.dumps(c, ensure_ascii=False), c['created']),
        )
    return c


def _comment_changed(c: Json, why: str, by: str) -> None:
    for fn in _comment_listeners:
        fn(c, why, by)


def handles_in(body: str) -> list[str]:
    """The @handles a text mentions, lowercased, each once, in order."""
    out: list[str] = []
    for m in MENTION.finditer(body):
        h = m.group(1).lower().rstrip('.')
        if h not in out:
            out.append(h)
    return out


def comment(card_id: str, body: str, author: Json, *, by: str, parent: str = '', local: bool = False,
            **fields: Any) -> Json:  # fmt: skip
    """A new comment (a reply to `parent`'s thread when given) -> it as kept."""
    body = str(body).strip()[:20000]
    if not body:
        raise DocketError('Write something first.')
    card = must(card_id)
    if parent:
        up = comment_get(parent)
        if up is None or up['card'] != card_id:
            raise DocketError('No such thread.')
        parent = up['parent'] or up['id']  # one level of replies, like Linear
    if fields.get('id') and (comment_get(str(fields['id'])) or not re.fullmatch(r'[\w-]{8,64}', str(fields['id']))):
        raise DocketError('That comment exists.')
    now = time.time()
    c = _fresh(COMMENT, {'id': fields.pop('id', None) or str(uuid.uuid4()), 'card': card_id, 'parent': parent,
                         'body': body, 'author': author, 'created': fields.pop('created', None) or now,
                         'mentions': handles_in(body), 'local': local, **fields})  # fmt: skip
    with _lock:
        comment_save(c)
        log(card, 'commented', by, detail=f'{author.get("name") or author.get("kind")}: {body[:200]}')
        save(card)  # the card's updated time moves
    _comment_changed(c, 'created', by)
    return c


def comment_edit(comment_id: str, body: str, by: str, author_id: str = 'owner') -> Json:
    """Change a comment's text: the owner's own only (author_id), unless the sync writes Linear's."""
    body = str(body).strip()[:20000]
    with _lock:
        c = comment_get(comment_id)
        if c is None or c['deleted']:
            raise DocketError('No such comment.')
        if by != 'linear' and c['author'].get('id') != author_id:
            raise DocketError('You can edit only your own comments.')
        if not body:
            raise DocketError('Write something first, or delete it.')
        if c['body'] == body:
            return c
        c.update(body=body, edited=time.time(), mentions=handles_in(body))
        comment_save(c)
    _comment_changed(c, 'edited', by)
    return c


def comment_delete(comment_id: str, by: str, author_id: str = 'owner') -> Json:
    with _lock:
        c = comment_get(comment_id)
        if c is None or c['deleted']:
            raise DocketError('No such comment.')
        if by != 'linear' and c['author'].get('id') != author_id:
            raise DocketError('You can delete only your own comments.')
        c.update(deleted=True, body='')
        comment_save(c)
        card = get(c['card'])
        if card:
            log(card, 'comment_deleted', by)
    _comment_changed(c, 'deleted', by)
    return c


def react(comment_id: str, emoji: str, who: Json, by: str, on: bool | None = None, linear: str = '') -> Json:
    """Toggle `who`'s reaction (on: set it as given) -> the comment."""
    if not emoji or len(emoji) > 16:
        raise DocketError('Pick an emoji.')
    with _lock:
        c = comment_get(comment_id)
        if c is None or c['deleted']:
            raise DocketError('No such comment.')
        people = list(c['reactions'].get(emoji) or [])
        mine = next((p for p in people if p['id'] == who['id']), None)
        want = (mine is None) if on is None else on
        if want and mine is None:
            people.append({'id': who['id'], 'name': who.get('name') or '', 'linear': linear})
        elif want and mine is not None and linear:
            mine['linear'] = linear
        elif not want and mine is not None:
            people = [p for p in people if p['id'] != who['id']]
            if mine['linear'] and by != 'linear':
                c['gone'] = [*c['gone'], mine['linear']]  # Linear has it: the sync takes it back there
        else:
            return c
        reactions = {**c['reactions'], emoji: people}
        c['reactions'] = {k: v for k, v in reactions.items() if v}
        comment_save(c)
    _comment_changed(c, 'reacted', by)
    return c


def comment_update(c: Json, **fields: Any) -> Json:
    """The sync's own fields of a comment (linear_id, pending, sync_note, local)."""
    with _lock:
        fresh = comment_get(c['id']) or c
        fresh.update(fields)
        comment_save(fresh)
        c.update(fresh)
    return c


# --- notices: what the owner is told on the hub (Needs you and a push), never in a chat app -------------------------


def notice(card_id: str, kind: str, comment_id: str = '', who: str = '') -> None:
    """kind: mention (someone @mentioned the owner) | reply (a companion answered the owner) | asked."""
    with _lock, _db() as conn:
        conn.execute('insert into notices (card, at, kind, comment, who) values (?, ?, ?, ?, ?)',
                     (card_id, time.time(), kind, comment_id, who[:80]))  # fmt: skip


def notices(limit: int = 50) -> list[Json]:
    with _lock, _db() as conn:
        rows = conn.execute(
            'select id, card, at, kind, comment, who, read from notices order by at desc, id desc limit ?', (limit,)
        ).fetchall()
    keys = ('id', 'card', 'at', 'kind', 'comment', 'who', 'read')
    return [{**dict(zip(keys, r, strict=True)), 'read': bool(r[6])} for r in rows]


def read_notices(card_id: str = '') -> int:
    """Mark the owner's notices read (one card's, or all) -> how many were unread."""
    with _lock, _db() as conn:
        where = 'read = 0' + (' and card = ?' if card_id else '')
        n = conn.execute(f'select count(*) from notices where {where}', (card_id,) if card_id else ()).fetchone()[0]
        conn.execute(f'update notices set read = 1 where {where}', (card_id,) if card_id else ())
    return int(n)


# --- companion runs (mentions.py drives them) -------------------------------------------------------------------------


RUN: Json = {'id': '', 'card': '', 'comment': '', 'root': '', 'persona': '', 'thread': '', 'state': 'queued',
             'asked': 0.0, 'started': 0.0, 'ended': 0.0, 'note': '', 'reply': '', 'reminded': False}  # fmt: skip


def runs(card_id: str = '', states: tuple[str, ...] = ()) -> list[Json]:
    with _lock, _db() as conn:
        q, args = ('select data from runs where card = ?', (card_id,)) if card_id else ('select data from runs', ())
        rows = [_fresh(RUN, json.loads(d)) for (d,) in conn.execute(q, args)]
    rows = [r for r in rows if not states or r['state'] in states]
    return sorted(rows, key=lambda r: r['asked'])


def run_save(run: Json) -> Json:
    with _lock, _db() as conn:
        conn.execute('insert into runs (id, card, data) values (?, ?, ?) on conflict(id) do update set data ='
                     ' excluded.data', (run['id'], run['card'], json.dumps(run, ensure_ascii=False)))  # fmt: skip
    return run


# --- bulk -----------------------------------------------------------------------------------------------------------


def bulk(card_ids: list[str], values: Json, by: str) -> list[Card]:
    """One change to many cards (the list's multi-select): status, priority, assignee, labels to add or remove,
    agent, estimate, due, or archive. All or nothing is checked first."""
    if not card_ids or len(card_ids) > 500:
        raise DocketError('Pick the issues first.')
    for cid in card_ids:
        card = must(cid)
        if 'status' in values and status(str(values['status'])) is None:
            raise DocketError('Not a status.')
        for key in ('priority', 'assignee', 'estimate', 'due', 'project'):
            if key in values:
                _edited(key, values[key], card)
        if values.get('agent') is True and values.get('persona'):
            _edited('persona', values['persona'], card)
    out = []
    for cid in card_ids:
        card = must(cid)
        if 'status' in values and values['status'] != card['status']:
            card = move(cid, str(values['status']), by)
        edits: dict[str, Any] = {
            k: values[k] for k in ('priority', 'assignee', 'estimate', 'due', 'project') if k in values
        }
        if 'add_labels' in values or 'remove_labels' in values:
            gone = {str(x).lower() for x in values.get('remove_labels') or []}
            edits['labels'] = [x for x in card['labels'] if x.lower() not in gone] + list(
                values.get('add_labels') or []
            )
        if edits:
            card = edit(cid, edits, by)
        if 'agent' in values:
            card = assign(cid, values['agent'] is True, by, str(values.get('persona') or ''))
        if values.get('archive') is True:
            card = archive(cid, by)
        out.append(card)
    return out


# --- what the hub shows -----------------------------------------------------------------------------------------------


def waits_on(card: Card) -> str:
    """The badge: '' | you | someone | stuck."""
    if card['ask'] or card['stage'] == 'blocked':
        return 'you'
    if card['stage'] == 'failed' or card['sync']['state'] == 'error':
        return 'stuck'
    if card['stage'] == 'merge_ok' and card['note']:
        return 'you'
    return ''


SHOWN = (
    'id', 'number', 'title', 'body', 'status', 'position', 'priority', 'labels', 'project', 'assignee', 'agent',
    'persona', 'estimate', 'due', 'parent', 'author', 'author_owner', 'origin', 'stage', 'ask', 'note', 'risk',
    'reasons', 'plan', 'thread', 'branch', 'pr', 'pr_url', 'verdict', 'rounds', 'ci', 'live', 'linear_key',
    'linear_url', 'created', 'updated', 'entered',
)  # fmt: skip


def shown(card: Card) -> Json:
    out = {k: card[k] for k in SHOWN}
    out['identifier'] = identifier(card)
    out['waits_on'] = waits_on(card)
    out['synced'] = 'pending' if card['pending'] and card['sync']['state'] == 'ok' else card['sync']['state']
    out['sync_note'] = card['sync']['note']
    return out


def shown_comment(c: Json) -> Json:
    keys = ('id', 'parent', 'body', 'author', 'created', 'edited', 'deleted', 'reactions', 'mentions', 'local', 'run')
    out = {k: c[k] for k in keys}
    out['reactions'] = [{'emoji': e, 'people': [{'id': p['id'], 'name': p['name']} for p in who]}
                        for e, who in c['reactions'].items()]  # fmt: skip
    out['synced'] = 'local' if c['local'] else ('pending' if c['pending'] else ('linear' if c['linear_id'] else ''))
    out['sync_note'] = c['sync_note']
    return out


def counts() -> dict[str, Any]:
    """What an admin sees of someone's board: numbers only, never a title; and when the owner's newest unread notice
    came (a number, so a new one can be pushed to them)."""
    live = [c for c in cards() if type_of(c['status']) != 'canceled']
    role = {c['id']: role_of(c['status']) for c in live}
    with _lock, _db() as conn:
        unread, newest = conn.execute('select count(*), max(at) from notices where read = 0').fetchone()
    return {
        'ready': sum(role[c['id']] == 'ready' for c in live),
        'working': sum(role[c['id']] == 'working' for c in live),
        'review': sum(role[c['id']] == 'review' for c in live),
        'waits_on_you': sum(waits_on(c) == 'you' for c in live),
        'mentions': int(unread or 0),
        'mention_at': float(newest or 0),
    }
