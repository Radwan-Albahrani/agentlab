"""Docket, the agent's kanban board: its cards, their history and its settings. This module is the only writer of all
three (scripts/archcheck.py); the pipeline (pipeline.py) and the Linear sync (linear.py) change cards through it.

One board per agent, so per person: it lives in the agent's own home and the hub reaches it only through the owner's
routes. Cards are JSON documents in SQLite, read with CARD's defaults, so a card written by an older version (a field
missing) always loads and an unknown field is kept.

Columns (where the work is): backlog, ready, working, review, done; canceled cards are hidden. A card's `stage` is
where its pipeline run stands (STAGES below; '' before any run). `agent`: the card is assigned to the agent, the only
cards it picks up unless the setting pickup_all is on. `ask`: what the card waits on the owner for (a plan to approve,
a merge, a colleague's card to start, whether to stop a run), decided from the hub's card sheet."""

import json
import os
import sqlite3
import threading
import time
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from typing import Any

from util import HOME, read_json, write_atomic

Card = dict[str, Any]
STATE = os.path.join(HOME, '.local', 'state', 'agent', 'docket')
DB = os.path.join(STATE, 'docket.db')
SETTINGS = os.path.join(HOME, '.config', 'agent', 'docket.json')

COLUMNS = ('backlog', 'ready', 'working', 'review', 'done', 'canceled')
SHOWN_COLUMNS = COLUMNS[:5]
LABELS = {'backlog': 'Backlog', 'ready': 'Ready', 'working': 'Working', 'review': 'Review', 'done': 'Done'}
DONE_MEANS = {
    'backlog': 'Ideas and later work',
    'ready': 'Clear enough to start',
    'working': 'Planned and being built',
    'review': 'A pull request under review',
    'done': 'Merged, or closed',
}
PRIORITIES = (0, 1, 2, 3, 4)  # Linear's: 0 none, 1 urgent, 2 high, 3 medium, 4 low

# A run's stages and the moves between them (the pipeline's machine). blocked: the agent asked the owner something;
# stopped: the owner (or a move out of the column) stopped it; failed: it could not go on.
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
COLUMN_OF = {  # the column a stage puts its card in ('' : the card stays where it is)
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
}
CHOICES = {
    'pickup': ('auto', 'ask', 'off'),
    'plans': ('always', 'risky', 'never'),
    'merge': ('ask', 'low_risk', 'never'),
}

CARD: Card = {  # every field and its default; a stored card is read over these
    'id': '',
    'title': '',
    'body': '',
    'column': 'backlog',
    'position': 0.0,
    'priority': 0,
    'labels': [],
    'project': '',
    'agent': False,
    'author': '',  # who wrote it ('' : the owner)
    'author_owner': True,
    'origin': 'hub',  # hub | linear | agent (proposed by the agent: lands in Backlog)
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
    'pending': {},  # {field: [value, at]}: our changes Linear has not confirmed yet
    'sync': {'state': 'ok', 'note': '', 'tries': 0, 'next': 0.0},
    'created': 0.0,
    'updated': 0.0,
    'entered': 0.0,
    'archived': False,
}

_lock = threading.RLock()
_listeners: list[Callable[[Card, str, str], None]] = []  # fn(card, why, by) after a change: the sync queues it


class DocketError(ValueError):
    """A change the board refuses; its text is shown to the owner."""


def on_change(fn: Callable[[Card, str, str], None]) -> Callable[[Card, str, str], None]:
    _listeners.append(fn)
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
        with conn:
            yield conn
    finally:
        conn.close()


def _read(data: str) -> Card:
    """A stored card over CARD's defaults (fresh copies of the lists and dicts)."""
    stored = json.loads(data)
    card = json.loads(json.dumps(CARD))
    card.update(stored)
    return card


def cards(include_archived: bool = False) -> list[Card]:
    with _lock, _db() as conn:
        rows = [_read(d) for (d,) in conn.execute('select data from cards')]
    return [c for c in rows if include_archived or not c['archived']]


def get(card_id: str) -> Card | None:
    with _lock, _db() as conn:
        row = conn.execute('select data from cards where id = ?', (card_id,)).fetchone()
    return _read(row[0]) if row else None


def must(card_id: str) -> Card:
    card = get(card_id)
    if card is None:
        raise DocketError('No such card.')
    return card


def by_linear(linear_id: str) -> Card | None:
    return next((c for c in cards(True) if c['linear_id'] == linear_id), None)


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
    """One line of the card's history (append-only): moves, stages, sync, conflicts, decisions."""
    with _lock, _db() as conn:
        conn.execute(
            'insert into card_log (card, at, kind, by, from_, to_, detail) values (?, ?, ?, ?, ?, ?, ?)',
            (card['id'], time.time(), kind, by, frm, to, detail[:2000]),
        )


def history(card_id: str, limit: int = 200) -> list[dict[str, Any]]:
    with _lock, _db() as conn:
        rows = conn.execute(
            'select at, kind, by, from_, to_, detail from card_log where card = ? order by at desc, id desc limit ?',
            (card_id, limit),
        ).fetchall()
    return [dict(zip(('at', 'kind', 'by', 'from', 'to', 'detail'), r, strict=True)) for r in rows]


def _changed(card: Card, why: str, by: str) -> None:
    for fn in _listeners:
        fn(card, why, by)


# --- settings -------------------------------------------------------------------------------------------------------


def settings() -> dict[str, Any]:
    """The board's settings over their defaults; a value that is not allowed reads as its default."""
    stored = read_json(SETTINGS, {})
    out = dict(SETTING_DEFAULTS)
    if isinstance(stored, dict):
        for k, v in stored.items():
            if k in out and _valid(k, v):
                out[k] = v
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
    write_atomic(SETTINGS, json.dumps(stored, indent=1) + '\n')
    return settings()


def label(agent_id: str) -> str:
    """The Linear label that assigns an issue to this agent: the owner's choice, else the agent's id."""
    return settings()['linear_label'] or agent_id


# --- positions ------------------------------------------------------------------------------------------------------


def _column_cards(column: str, skip: str = '') -> list[Card]:
    return sorted(
        (c for c in cards() if c['column'] == column and c['id'] != skip), key=lambda c: (c['position'], c['created'])
    )


def position_before(column: str, before: str | None, skip: str = '') -> float:
    """A position in `column` just before card `before` (None: at the end). Positions are floats, like Linear's
    sortOrder, so they map onto each other; a gap too small to split renumbers the column."""
    peers = _column_cards(column, skip)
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
        return position_before(column, before, skip)
    return (lo + hi) / 2


# --- changes ----------------------------------------------------------------------------------------------------------


def new_card(title: str, *, by: str, column: str = 'backlog', body: str = '', **fields: Any) -> Card:
    title = ' '.join(str(title).split())[:300]
    if not title:
        raise DocketError('Give the card a title.')
    if column not in SHOWN_COLUMNS:
        raise DocketError('Not a column.')
    now = time.time()
    card = json.loads(json.dumps(CARD))
    card.update(fields)
    card.update(
        {
            'id': fields.get('id') or str(uuid.uuid4()),
            'title': title,
            'body': str(body)[:20000],
            'column': column,
            'created': now,
            'entered': now,
        }
    )
    with _lock:
        card['position'] = position_before(column, None)
        save(card, now)
        log(card, 'created', by, to=column, detail=title)
    _changed(card, 'created', by)
    return card


def edit(card_id: str, values: dict[str, Any], by: str) -> Card:
    """The owner's edit of title, body, priority or project (Linear owns the first three for a linked card: the edit
    is pushed, and Linear's answer wins if both changed)."""
    with _lock:
        card = must(card_id)
        for key, raw in values.items():
            value = _edited(key, raw)
            if card[key] != value:
                log(card, 'edited', by, str(card[key])[:200], str(value)[:200], key)
                card[key] = value
        save(card)
    _changed(card, 'edited', by)
    return card


def _edited(key: str, value: Any) -> Any:
    """An edited field's value as the card keeps it; DocketError when it can't be."""
    if key == 'title':
        title = ' '.join(str(value).split())[:300]
        if not title:
            raise DocketError('A card needs a title.')
        return title
    if key == 'body':
        return str(value)[:20000]
    if key == 'priority':
        if value not in PRIORITIES:
            raise DocketError('Priority is 0 (none) to 4 (low).')
        return value
    if key == 'project':
        return str(value)[:200]
    raise DocketError(f'{key} cannot be edited.')


def move(card_id: str, column: str, by: str, before: str | None = None) -> Card:
    """Move a card to `column` (before card `before`, or at the end). The pipeline's own moves come through set_stage;
    a person's move of a running card out of its column stops the run (the pipeline sees `stopped`)."""
    if column not in COLUMNS:
        raise DocketError('Not a column.')
    with _lock:
        card = must(card_id)
        old = card['column']
        card['position'] = position_before(column, before, skip=card_id)
        if old != column:
            card['column'], card['entered'] = column, time.time()
            log(card, 'moved', by, old, column)
            if card['stage'] in RUNNING and COLUMN_OF.get(card['stage']) != column and by != 'pipeline':
                _to(card, 'stopped', by, f'moved to {LABELS.get(column, column)}')
            elif column in ('ready', 'backlog') and card['stage'] in ('stopped', 'failed', 'merged'):
                _to(card, '', by, 'moved back')
        else:
            log(card, 'reordered', by, detail=column)
        save(card)
    _changed(card, 'moved' if old != column else 'reordered', by)
    return card


def assign(card_id: str, on: bool, by: str) -> Card:
    """Assign the card to the agent (it may pick it up) or take it back. Taking back a running card asks the owner
    whether to stop it; the run goes on until they say."""
    with _lock:
        card = must(card_id)
        if card['agent'] == on:
            return card
        card['agent'] = on
        log(card, 'assigned' if on else 'unassigned', by)
        if not on and card['stage'] in RUNNING and by != 'owner-stop':
            ask(
                card,
                'stop',
                'You took it off the agent while it works on it. Stop the run?',
                'Stop it',
                'Let it finish',
            )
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


def set_stage(card: Card, stage: str, by: str = 'pipeline', detail: str = '') -> Card:
    """Move the card's run to `stage` (only along STAGES); its column follows the stage."""
    with _lock:
        _to(card, stage, by, detail)
        column = COLUMN_OF.get(stage)
        if column and card['column'] != column:
            old = card['column']
            card['column'], card['entered'] = column, time.time()
            card['position'] = position_before(column, None, skip=card['id'])
            log(card, 'moved', by, old, column)
            save(card)
            _changed(card, 'moved', by)
        else:
            save(card)
    return card


def _to(card: Card, stage: str, by: str, detail: str = '') -> None:
    old = card['stage']
    if stage not in STAGES.get(old, ()):
        raise DocketError(f'A card cannot go from {old or "idle"} to {stage or "idle"}.')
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
    """The pipeline's or the sync's own fields (never the stage or the column: set_stage and move)."""
    if {'stage', 'column', 'id'} & fields.keys():
        raise DocketError('stage and column change through set_stage and move')
    with _lock:
        card.update(fields)
        save(card)
    return card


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
    'id', 'title', 'body', 'column', 'position', 'priority', 'labels', 'project', 'agent', 'author', 'author_owner',
    'origin', 'stage', 'ask', 'note', 'risk', 'reasons', 'plan', 'thread', 'branch', 'pr', 'pr_url', 'verdict',
    'rounds', 'ci', 'live', 'linear_key', 'linear_url', 'created', 'updated', 'entered',
)  # fmt: skip


def shown(card: Card) -> dict[str, Any]:
    out = {k: card[k] for k in SHOWN}
    out['waits_on'] = waits_on(card)
    out['synced'] = 'pending' if card['pending'] and card['sync']['state'] == 'ok' else card['sync']['state']
    out['sync_note'] = card['sync']['note']
    return out


def counts() -> dict[str, int]:
    """What an admin sees of someone's board: numbers only, never a title."""
    live = [c for c in cards() if c['column'] != 'canceled']
    return {
        'ready': sum(c['column'] == 'ready' for c in live),
        'working': sum(c['column'] == 'working' for c in live),
        'review': sum(c['column'] == 'review' for c in live),
        'waits_on_you': sum(waits_on(c) == 'you' for c in live),
    }
