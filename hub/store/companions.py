"""What companion bots publish (the contract: companion_tables.py), read-only except settings.json and asks/."""

import os
import re
import threading
import time
import uuid
from collections.abc import Iterator, Sequence
from contextlib import contextmanager, suppress
from functools import cache
from typing import Any, Literal, NamedTuple, TypedDict, cast

from sqlalchemy import ColumnElement, Engine, RowMapping, and_, create_engine, func, inspect, or_, select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session
from sqlalchemy.pool import NullPool

import cluster
from shapes import Json

from . import companion_config
from . import secrets as store_secrets
from .companion_tables import (
    CARD,
    WHATSAPP_LINK,
    Channel,
    ChannelData,
    ChannelRow,
    ChannelState,
    Decision,
    DecisionRow,
    Event,
    Field,
    Heartbeat,
    HubAsk,
    Item,
    Poll,
    Pull,
    RunnerStatus,
    TaskCard,
    ThreadLine,
    WhatsappLink,
)
from .files import read_json, write_json, write_text
from .settings_rule import dumps, normalise

ROOT = os.environ.get('COMPANIONS_DIR', '/companions')
LOG_TAIL = 200_000  # bytes
LIVE_WITHIN = 45  # s
TASKS_SHOWN, EVENTS_SHOWN, POLLS_SHOWN, LINES_SHOWN = 300, 600, 20, 400
APPS = {'slack': 'Slack', 'telegram': 'Telegram', 'whatsapp': 'WhatsApp'}
# where its owner talks to it one to one, in each app
DMS = {'slack': 'Slack DM', 'telegram': 'Telegram chat with it', 'whatsapp': 'WhatsApp "Message yourself" chat'}
# Choices that act as the owner (their Slack user token) or need Slack's workspace: errands and team mode
# (mode), dry run, and "everyone on the team" review requests. Telegram has neither.
SLACK_ONLY_CHOICES = {'mode': {'team', 'owner'}, 'review_requests': {'team'}}
HOLD_S = 6.0  # an approval waits this long in the hub before it reaches the bot, so the owner can undo it
_held: dict[tuple[str, str], threading.Timer] = {}  # (companion, decision): the approval waiting to go
_held_lock = threading.Lock()

State = Literal['live', 'disconnected', 'offline', 'unconfigured']


class AppLink(TypedDict):
    """One chat app a companion runs on (a channel), and where its connection stands: derived once, here."""

    id: str
    name: str
    connected: bool | None  # the heartbeat's word (None: the bot has not said)
    state: ChannelState
    detail: str  # why it is down, connecting or waiting ('' when all is well)
    since: float | None  # when it entered that state (None: unknown)
    link: str  # the bot's own address (https://t.me/<bot>, the Slack workspace), or ''
    home: bool  # where what belongs to no conversation reaches the owner (store.companion_config)
    paused: bool  # the owner turned it off
    features: list[Feature]  # what its app can do that the owner turns on or off ([] until the bot says)


class Feature(Field):
    value: Any  # the owner's choice, else the default


def app(name: str) -> str:
    """'slack' or 'telegram': the first app in agentctl's list, what the hub's wording names it by (the home the owner
    picks is companion_config's)."""
    return cluster.app(name)


def app_name(name: str) -> str:
    """The first app as people read it: 'Slack' or 'Telegram'."""
    return APPS[app(name)]


def apps(name: str, heartbeat: Heartbeat, runner: RunnerStatus, rows: dict[str, ChannelData]) -> list[AppLink]:
    """Every app it runs on (agentctl's list), each in its channel state: paused when the owner turned it off (before the
    restart lands too), else the bot's own row while it is running; else, or from a bot older than the channels table,
    what the secrets, the runner and the heartbeat say."""
    conns = heartbeat.get('connections') or {}
    running = _state(heartbeat) != 'offline' and runner.get('state') != 'not configured'
    config = companion_config.read(name)
    chosen = companion_config.features(name)
    out: list[AppLink] = []
    for a in cluster.apps(name):
        row = rows.get(a)
        fields = (row.get('features') or []) if row else []
        link = AppLink(
            id=a,
            name=APPS[a],
            connected=conns.get(a),
            state='connecting',
            detail='',
            since=None,
            link='',
            home=a == config['home'],
            paused=a in config['paused'],
            features=[
                Feature(**f, value=normalise(f, chosen.get(a, {}).get(f['key'], f['default']))[0]) for f in fields
            ],
        )
        missing = store_secrets.missing_required(name, a)
        if link['paused']:
            link['state'] = 'paused'
            link['since'] = row['since'] if row and row['state'] == 'paused' else None
        elif running and row:
            link['state'], link['detail'], link['since'] = row['state'], row['detail'], row['since']
            link['link'] = row['link']
        elif missing:
            link['state'], link['detail'] = 'needs_setup', f'missing {", ".join(missing)}'
        elif not running:
            link['state'], link['detail'] = 'down', runner.get('error') or 'the companion is not running'
            link['since'] = heartbeat.get('at')
        elif conns.get(a) is not None:
            link['state'] = 'live' if conns[a] else 'down'
        out.append(link)
    return out


Record = dict[str, Any]  # a row's columns over its JSON `data` (keys the bot decides: ledger items, polls, pulls)


class Task(TypedDict):
    """A task card (TaskCard's columns but `updated`) with its ledger items, oldest first."""

    id: str
    title: str
    kind: str
    requester: str
    status: str
    waiting: str
    outcome: str
    started: str
    ended: str
    thread: str
    slack: str
    source: str
    resumes_at: str
    started_by: str
    via: str
    approved_by: str
    party: str
    phase: str
    case_link: str
    project: str
    route_by: str
    route_why: str
    summary: str  # a long case, summarized ('' when none)
    copied: str  # '81/144': messages copied into the case's copy thread
    clearing: str  # '700/8685': an old copy thread being deleted
    items: list[Record]
    conversation: list[Record]  # a case's thread as it stands in the chat app (companion ThreadLine)


class EventRow(TypedDict):
    at: float
    kind: str | None
    title: str | None
    task: str | None
    to: str | None
    detail: str | None
    ok: bool


ShownDecision = DecisionRow  # `change` reads False from a companion older than it


class Board(NamedTuple):
    """What the bot's database holds, newest first."""

    tasks: list[Task]
    events: list[EventRow]
    polls: list[Record]
    pulls: list[Record]
    channels: dict[str, ChannelData]  # {app: its connection}
    decisions: list[ShownDecision]  # on the owner now, oldest first
    task_count: int  # all its tasks, counted (`tasks` is the newest window)


TemplateUpdate = TypedDict(
    'TemplateUpdate', {'state': str, 'detail': str, 'from': str, 'to': str, 'at': str}, total=False
)


class Companion(TypedDict):
    name: str
    app: str  # its first app: 'slack' or 'telegram'
    app_name: str  # 'Slack' or 'Telegram'
    apps: list[AppLink]
    profile: str
    display: str
    url: str
    problem: str
    heartbeat: Heartbeat
    state: State
    tasks: list[Task]
    task_count: int  # all its tasks, counted in its database (`tasks` is the newest window)
    asks: int  # requests and drafts waiting on the owner's OK with no task of their own
    decisions: list[ShownDecision]  # on the owner now, oldest first: for their eyes only (screens decide)
    events: list[EventRow]
    polls: list[Record]
    pulls: list[Record]
    template_update: TemplateUpdate


def _folder(name: str) -> str:
    return os.path.join(ROOT, name)


def _heartbeat(name: str) -> Heartbeat:
    """The bot's heartbeat.json, or {} before it ever wrote one."""
    beat: Heartbeat = read_json(os.path.join(_folder(name), 'heartbeat.json'), {})
    return beat


def _state(heartbeat: Heartbeat) -> State:
    fresh = time.time() - heartbeat.get('at', 0) < LIVE_WITHIN
    if not fresh:
        return 'offline'
    return 'live' if heartbeat.get('connected') else 'disconnected'


@cache
def _engine(path: str) -> Engine:
    """companion.db read-only, a fresh connection per session (the bot writes it all the time)."""
    return create_engine(f'sqlite:///file:{path}?mode=ro&uri=true', poolclass=NullPool, connect_args={'timeout': 3})


class Db(NamedTuple):
    """An open companion.db and what it has: an older bot lacks newer tables and the tasks table's newer columns."""

    s: Session
    tables: set[str]
    columns: set[str]  # the tasks table's


@contextmanager
def _reading(name: str) -> Iterator[Db | None]:
    """The companion's database for one read, or None when there is none or it can't be opened. A read that fails
    midway (the bot holds a lock past the timeout) ends the block: the caller's fallback after it follows."""
    path = os.path.join(_folder(name), 'companion.db')
    if not os.path.isfile(path):
        yield None
        return
    with Session(_engine(path)) as s:
        try:
            schema = inspect(s.connection())
            tables = set(schema.get_table_names())
            columns = {c['name'] for c in schema.get_columns('tasks')} if 'tasks' in tables else set()
        except SQLAlchemyError:
            yield None
            return
        with suppress(SQLAlchemyError):
            yield Db(s, tables, columns)


def _task(row: RowMapping, items: list[Record], conversation: list[Record]) -> Task:
    """A card from the columns the bot's database has: an older bot lacks the newer ones, which read as ''. Task's
    keys are CARD's (test_a_task_carries_every_card_column), all text."""
    card = {key: str(row.get(key) or '') for key in CARD}
    return cast(Task, {**card, 'items': items, 'conversation': conversation})


def _tasks(
    db: Db,
    ledger: bool,
    where: ColumnElement[bool] | None = None,
    limit: int = TASKS_SHOWN,
    offset: int = 0,
) -> list[Task]:
    """The newest cards (those `where` picks, after the newest `offset`); with `ledger`, each with its ledger items and
    its case's conversation (one query each for all of them)."""
    shown = [c for key, c in TaskCard.__table__.c.items() if key in CARD and key in db.columns]
    q = select(*shown).order_by(TaskCard.started.desc(), TaskCard.id.desc()).limit(limit).offset(offset)
    rows = db.s.execute(q if where is None else q.where(where)).mappings().all()
    ids = [str(r['id']) for r in rows]
    items = _items(db.s, ids) if ledger and 'items' in db.tables else {}
    lines = _lines(db.s, ids) if ledger and 'thread' in db.tables else {}
    return [_task(r, items.get(str(r['id']), []), lines.get(str(r['id']), [])) for r in rows]


def _lines(s: Session, task_ids: Sequence[str]) -> dict[str, list[Record]]:
    """{task id: its case's thread as it stands in the chat app, oldest first}: the newest LINES_SHOWN of each."""
    if not task_ids:
        return {}
    newest = func.row_number().over(partition_by=ThreadLine.task, order_by=ThreadLine.at.desc()).label('newest')
    window = select(ThreadLine.task, ThreadLine.at, ThreadLine.data, newest).where(ThreadLine.task.in_(task_ids))
    kept = window.subquery()
    out: dict[str, list[Record]] = {}
    for task, at, data in s.execute(
        select(kept.c.task, kept.c.at, kept.c.data).where(kept.c.newest <= LINES_SHOWN).order_by(kept.c.task, kept.c.at)
    ):
        out.setdefault(task, []).append({**(data or {}), 'at': at})
    return out


def _items(s: Session, task_ids: Sequence[str]) -> dict[str, list[Record]]:
    """{task id: its ledger items, oldest first}: every message in and out and what waits on the owner."""
    if not task_ids:
        return {}
    out: dict[str, list[Record]] = {}
    for it in s.scalars(select(Item).where(Item.task.in_(task_ids)).order_by(Item.task, Item.seq)):
        out.setdefault(it.task, []).append(
            {**(it.data or {}), 'seq': it.seq, 'kind': it.kind, 'state': it.state, 'at': it.at}
        )
    return out


def _events(s: Session) -> list[EventRow]:
    rows = s.scalars(select(Event).order_by(Event.at.desc(), Event.id.desc()).limit(EVENTS_SHOWN))
    return [
        EventRow(at=e.at, kind=e.kind, title=e.title, task=e.task, to=e.to, detail=e.detail, ok=bool(e.ok))
        for e in rows
    ]


def _polls(s: Session) -> list[Record]:
    """Open polls first, then the latest closed ones."""
    rows = s.scalars(select(Poll).order_by(Poll.open.desc(), Poll.closes.desc()).limit(POLLS_SHOWN))
    return [{**p.data, 'id': p.id, 'task': p.task, 'open': bool(p.open), 'closes': p.closes} for p in rows]


def _pulls(s: Session) -> list[Record]:
    """Open pull requests, newest activity first."""
    return [_pull_record(p) for p in s.scalars(select(Pull).order_by(Pull.updated.desc()))]


def _pull_record(p: Pull) -> Record:
    return {**p.data, 'id': p.id, 'repo': p.repo, 'number': p.number, 'updated': p.updated}


def _channels(s: Session) -> dict[str, ChannelData]:
    """{app: its connection} as the bot last wrote it; a bot older than the features column says none."""
    cols = [ChannelRow.app, ChannelRow.state, ChannelRow.detail, ChannelRow.since, ChannelRow.link]
    has_features = 'features' in {c['name'] for c in inspect(s.connection()).get_columns('channels')}
    out: dict[str, ChannelData] = {}
    for r in s.execute(select(*cols, *([ChannelRow.features] if has_features else []))):
        features = cast(list[Field], (r.features if has_features else None) or [])
        out[r.app] = ChannelData(
            app=r.app, state=r.state, detail=r.detail, since=r.since, link=r.link, features=features
        )
    return out


def _decision(r: Decision) -> ShownDecision:
    return {
        'id': r.id,
        'kind': r.kind,
        'state': r.state,
        'at': r.at,
        'title': str(r.data.get('title', '')),
        'body': str(r.data.get('body', '')),
        'who': str(r.data.get('who', '')),
        'task': str(r.data.get('task', '')),
        'yes': str(r.data.get('yes', '')),
        'no': str(r.data.get('no', '')),
        'result': str(r.data.get('result', '')),
        'change': r.data.get('change') is True,
    }


def _open_decisions(s: Session) -> list[ShownDecision]:
    """The decisions on the owner now (one the hub's answer is being acted on still counts), oldest first."""
    rows = s.scalars(select(Decision).where(Decision.state.in_(('waiting', 'deciding'))).order_by(Decision.at))
    return [_decision(r) for r in rows]


def decisions(name: str) -> list[ShownDecision]:
    """What waits for the owner's yes or no (and how the hub's answers turned out), oldest first; a bot older than
    the table has none."""
    with _reading(name) as db:
        if db and 'decisions' in db.tables:
            return [_decision(r) for r in db.s.scalars(select(Decision).order_by(Decision.at))]
    return []


def _waiting(name: str, decision: str) -> ShownDecision:
    row = next((d for d in decisions(name) if d['id'] == decision), None)
    if row is None or row['state'] != 'waiting':
        raise ValueError('That is not waiting any more: it was decided, replaced or withdrawn.')
    return row


def _unhold(name: str, decision: str) -> bool:
    """Cancel an approval the hub still holds; False when there was none (or it has gone to the bot)."""
    with _held_lock:
        timer = _held.pop((name, decision), None)
    if timer:
        timer.cancel()
    return timer is not None


def _send_held(name: str, decision: str) -> None:
    with _held_lock:
        if _held.pop((name, decision), None) is None:  # undone in the meantime
            return
    _drop(name, {'type': 'decide', 'decision': decision, 'approve': True, 'at': time.time()})


def decide(name: str, decision: str, approve: bool) -> ShownDecision:
    """The owner's yes or no on a decision still waiting: the bot runs it like its card's button. A yes waits HOLD_S
    here first, so it can be undone; the latest answer replaces one still held."""
    row = _waiting(name, decision)
    _unhold(name, decision)
    if not approve:
        _drop(name, {'type': 'decide', 'decision': decision, 'approve': False, 'at': time.time()})
        return row
    timer = threading.Timer(HOLD_S, _send_held, (name, decision))
    timer.daemon = True
    with _held_lock:
        _held[(name, decision)] = timer
    timer.start()
    return row


def undo(name: str, decision: str) -> None:
    """Take back a yes the hub still holds."""
    if not _unhold(name, decision):
        raise ValueError('Too late to undo: it has gone to the companion.')


def change(name: str, decision: str, text: str) -> ShownDecision:
    """A one-line instruction back to the companion instead of a yes or no; only where the decision says it takes one."""
    text = str(text or '').strip()
    if not text:
        raise ValueError('Say what to change first.')
    if len(text) > 500:
        raise ValueError('Keep it to one line (500 characters at most).')
    row = _waiting(name, decision)
    if not row['change']:
        raise ValueError(f'{cluster.display_name(name)} cannot take a change to this yet: decline it and tell it why.')
    _unhold(name, decision)
    _drop(name, {'type': 'change', 'decision': decision, 'text': text, 'at': time.time()})
    return row


def _read_db(name: str, detail: bool) -> Board:
    """The bot's database, newest first (with `detail`, each task's ledger and thread too); a table an older bot
    doesn't have yet reads as []."""
    with _reading(name) as db:
        if db:
            return Board(
                _tasks(db, detail) if db.columns else [],
                _events(db.s) if 'events' in db.tables else [],
                _polls(db.s) if 'polls' in db.tables else [],
                _pulls(db.s) if 'pulls' in db.tables else [],
                _channels(db.s) if 'channels' in db.tables else {},
                _open_decisions(db.s) if 'decisions' in db.tables else [],
                int(db.s.scalar(select(func.count()).select_from(TaskCard)) or 0) if db.columns else 0,
            )
    return Board([], [], [], [], {}, [], 0)


def status(name: str) -> RunnerStatus:
    """The companion runner's status.json (state, last error), or {}."""
    agent = cluster.companions().get(name, '')
    out: RunnerStatus = read_json(
        os.path.join(cluster.agent_dir(agent), 'workspace', '.companion', name, 'status.json'), {}
    )
    return out


def template_update(name: str) -> TemplateUpdate:
    """The last template update agentctl applied (template.json): {state, detail, from, to, at}, or {}."""
    r: Json = read_json(os.path.join(_folder(name), 'template.json'), {})
    if not r:
        return {}
    return {
        'state': r.get('result', ''),
        'detail': r.get('detail', ''),
        'from': r.get('template_from', ''),
        'to': r.get('template_to', ''),
        'at': r.get('at', ''),
    }


def companion(name: str, detail: bool = False) -> Companion:
    """What the companion's files say. List screens read it without `detail`: its tasks without their ledger items
    and conversation, the bulk of the database."""
    heartbeat = _heartbeat(name)
    tasks, events, polls, pulls, channels, decisions, task_count = _read_db(name, detail)
    st = status(name)
    state: State = 'unconfigured' if st.get('state') == 'not configured' else _state(heartbeat)
    owners = cluster.companions()
    return {
        'name': name,
        'app': app(name),
        'app_name': app_name(name),
        'apps': apps(name, heartbeat, st, channels),
        'profile': owners[name] if name in owners else str(heartbeat.get('agent', '')),
        'display': cluster.display_name(name),
        'url': url(name),
        'problem': st.get('error') or '',
        'heartbeat': heartbeat,
        'state': state,
        'tasks': tasks,
        'task_count': task_count,
        'asks': sum(1 for d in decisions if not d['task']),
        'decisions': decisions,
        'events': events,
        'polls': polls,
        'pulls': pulls,
        'template_update': template_update(name),
    }


def url(name: str) -> str:
    return f'/agents/{cluster.companions().get(name, "")}/{name}'


def settings(name: str) -> list[tuple[Json, Any]]:
    """[(field, current value)] from settings-schema.json and settings.json, without what its chat app can't do."""
    schema: list[Json] = read_json(os.path.join(_folder(name), 'settings-schema.json'), [])
    current: Json = read_json(os.path.join(_folder(name), 'settings.json'), {})
    if 'slack' not in cluster.apps(name):  # with Slack among its apps, its owner-acting modes work there
        schema = [_without_slack_modes(f) for f in schema]
        schema = [f for f in schema if not (f['key'] in SLACK_ONLY_CHOICES and len(f.get('options') or []) < 2)]
    return [(f, current.get(f['key'], f.get('default'))) for f in schema]


def _without_slack_modes(field: Json) -> Json:
    drop = SLACK_ONLY_CHOICES.get(field.get('key', ''))
    if not drop or field.get('type') != 'choice':
        return field
    options = [o for o in field.get('options') or [] if o.get('value') not in drop]
    default = field.get('default')
    return dict(field, options=options, default=options[0]['value'] if default in drop and options else default)


def _checked(field: Json, value: Any, app: str = 'Slack') -> Any:
    """The value as the companion will read it (settings_rule), refused whole if any of it was refused; then the hub's
    own limits on what it writes: text cut to 500 characters, each person once (100 at most), one pair per GitHub
    login, whatever its case (200 at most)."""
    value, refused = normalise(field, value, app)
    if refused:
        raise ValueError(refused[0])
    if field['type'] == 'text':
        return str(value)[:500]
    if field['type'] == 'people':
        return list(dict.fromkeys(value))[:100]
    if field['type'] == 'links':
        return list({p['github'].lower(): p for p in value}.values())[:200]
    return value


def set_setting(name: str, key: str, value: Any) -> Json:
    """Validate against the schema and write settings.json; returns the field."""
    if name not in cluster.companions():
        raise ValueError('Unknown companion.')
    field = {f['key']: f for f, _ in settings(name)}.get(key)
    if not field:
        raise ValueError('Unknown setting.')
    path = os.path.join(_folder(name), 'settings.json')
    current: Json = read_json(path, {})
    current[key] = _checked(field, value, app_name(name))
    write_text(path, dumps(current))
    return field


def set_person(name: str, key: str, person: str, on: bool) -> Json:
    """Add one person to a people setting, or take them off, in the file as it is now: the bot changes it too (the
    owner's "/allow" on WhatsApp), so a page shown before brings no one back and drops no one it didn't show."""
    stored = read_json(os.path.join(_folder(name), 'settings.json'), {}).get(key)
    people = [p for p in stored if p != person] if isinstance(stored, list) else []
    return set_setting(name, key, [*people, person] if on else people)


def channels(name: str) -> list[Channel] | None:
    """[{id, name, member}] the bot offers for asks, or None when it takes no asks."""
    return _heartbeat(name).get('channels')


def ask(name: str, text: str, channel: str, review: bool) -> None:
    """Drop an ask file for the bot; channel is one it is a member of, or ''."""
    text = str(text or '').strip()
    if not text:
        raise ValueError('Write what you want first.')
    if len(text) > 4000:
        raise ValueError('That is too long (4000 characters at most).')
    known = {c['id']: c for c in channels(name) or []}
    if channel and channel not in known:
        raise ValueError('Unknown channel.')
    if channel and not known[channel].get('member'):
        raise ValueError(
            f'{cluster.display_name(name)} is not in #{known[channel]["name"]} yet: invite it there first.'
        )
    _drop(name, {'text': text, 'channel': channel or '', 'review': bool(review), 'at': time.time()})


def log_tail(name: str) -> tuple[str, float]:
    """(end of the companion's log, mtime); ('', 0) before it ever ran."""
    agent = cluster.companions().get(name, '')
    path = os.path.join(cluster.agent_dir(agent), 'workspace', '.companion', name, 'logs', 'companion.log')
    try:
        with open(path, 'rb') as f:
            f.seek(max(0, os.path.getsize(path) - LOG_TAIL))
            return f.read().decode('utf-8', 'replace'), os.path.getmtime(path)
    except OSError:
        return '', 0


def save_secret(name: str, file: str, value: str) -> bool:
    """Set one of the companion's own secrets (created when missing); False if unchanged."""
    path = f'companions/{name}/{file}'
    if path not in store_secrets.secrets_map():
        raise ValueError('Not one of its secrets.')
    exists = path in {s['name'] for s in store_secrets.all_secrets()}
    return store_secrets.save(path, value, create=not exists)


def _drop(name: str, ask: HubAsk) -> None:
    """The one writer of an asks/<id>.json for the bot (Companion.take_asks)."""
    folder = os.path.join(_folder(name), 'asks')
    os.makedirs(folder, exist_ok=True)  # a companion that never got an ask has no folder yet
    write_json(os.path.join(folder, f'{time.time_ns()}-{uuid.uuid4().hex[:6]}.json'), ask)


def pulls_refresh(name: str) -> None:
    _drop(name, {'type': 'pulls', 'at': time.time()})


def test(name: str, app: str) -> None:
    """Ask the bot to send its owner a test message on one of its apps."""
    if app not in cluster.apps(name):
        raise ValueError(f'{cluster.display_name(name)} is not on that app.')
    _drop(name, {'type': 'test', 'app': app, 'at': time.time()})


def channels_refresh(name: str) -> None:
    _drop(name, {'type': 'channels', 'at': time.time()})


PHONE = re.compile(r'^\+?\d{7,15}$')  # international, digits only once spaces and dashes are gone


def whatsapp_link(name: str, phone: str) -> None:
    """Ask the companion to link its owner's WhatsApp: a QR code to scan, or with `phone` a pairing code."""
    if 'whatsapp' not in cluster.apps(name):
        raise ValueError(f'{cluster.display_name(name)} is not on WhatsApp.')
    digits = re.sub(r'[\s().-]', '', phone or '')
    if digits and not PHONE.match(digits):
        raise ValueError('Type your number with its country code, e.g. +49 170 1234567.')
    _drop(name, {'type': 'whatsapp_link', 'phone': digits.lstrip('+'), 'at': time.time()})


def whatsapp_person(phone: str) -> str:
    """A number with its country code (+49 170 1234567, 0049...) -> that person's WhatsApp id."""
    digits = re.sub(r'[\s().-]', '', phone or '')
    digits = '+' + digits[2:] if digits.startswith('00') else digits
    if not PHONE.match(digits) or digits.lstrip('+').startswith('0'):
        raise ValueError('Type their number with its country code, e.g. +49 170 1234567.')
    return f'{digits.lstrip("+")}@s.whatsapp.net'


def set_whatsapp_access(name: str, person: str, on: bool) -> None:
    """Give one WhatsApp person access, or take it back, in the one `access` setting (the bot's "/allow" and "/deny"
    write it too)."""
    if 'whatsapp' not in cluster.apps(name):
        raise ValueError(f'{cluster.display_name(name)} is not on WhatsApp.')
    if not person.endswith(('@s.whatsapp.net', '@lid')):
        raise ValueError('That is not a WhatsApp person.')
    set_person(name, 'access', person, on)


def whatsapp_card(name: str) -> WhatsappLink | None:
    """What the companion wrote for linking its owner's phone (a QR code or a code, or why it failed) while it still
    holds: a QR or code that expired, or a failure older than ten minutes, reads as None."""
    link: WhatsappLink = read_json(os.path.join(_folder(name), WHATSAPP_LINK), {})
    if not link:
        return None
    if link.get('state') == 'failed':
        return link if time.time() - link.get('at', 0) < 600 else None
    return link if link.get('expires', 0) > time.time() else None


def _pull(name: str, pr_id: str) -> Record | None:
    """One of its listed pull requests, or None."""
    with _reading(name) as db:
        if db and 'pulls' in db.tables:
            p = db.s.get(Pull, pr_id)
            return _pull_record(p) if p else None
    return None


def _poll_open(name: str, poll: str) -> bool:
    with _reading(name) as db:
        if db and 'polls' in db.tables:
            return db.s.scalar(select(Poll.id).where(Poll.id == poll, Poll.open)) is not None
    return False


def _has_thread(name: str, task: str) -> bool:
    """The case's thread was saved: there is something to copy again."""
    with _reading(name) as db:
        if db and 'thread' in db.tables:
            return db.s.scalar(select(ThreadLine.id).where(ThreadLine.task == task).limit(1)) is not None
    return False


def review(name: str, pr_id: str) -> Record:
    """Ask the bot to review one of its listed pull requests ("owner/repo#123")."""
    pr = _pull(name, pr_id)
    if not pr:
        raise ValueError('That pull request is not in the list any more; refresh it.')
    _drop(name, {'type': 'review', 'repo': pr['repo'], 'number': pr['number'], 'at': time.time()})
    return pr


def poll_change(name: str, poll: str, b: Json) -> None:
    """Ask the bot to change an open poll: multiple choice, closing time (epoch), or close now."""
    if not _poll_open(name, poll):
        raise ValueError('That poll is not open.')
    change: HubAsk = {'type': 'poll', 'poll': poll}
    if 'multiple' in b:
        change['multiple'] = bool(b['multiple'])
    if b.get('closes'):
        closes = float(b['closes'])
        if closes <= time.time():
            raise ValueError('Pick a closing time in the future.')
        change['closes'] = closes
    if b.get('close'):
        change['close'] = True
    if len(change) == 2:
        raise ValueError('Nothing to change.')
    _drop(name, change)


def remirror(name: str, task: str) -> None:
    """Copy a case's thread into the owner's DM again under a new head; the bot deletes the old copy thread."""
    if not _has_thread(name, task):
        raise ValueError('That case has no copy to make again.')
    _drop(name, {'type': 'remirror', 'task': task, 'at': time.time()})


CaseShow = Literal['you', 'open', 'all']
CASES = TaskCard.party.in_(('colleague', 'errand'))  # a case: someone else's conversation with the companion
_ASKING = ('waiting_owner', 'waiting_answer')
_OPEN = ('working', 'waiting_owner', 'waiting_answer', 'paused')


def _case_where(show: CaseShow) -> ColumnElement[bool]:
    """The cases a filter shows, as SQL: needs you (asking you, or an item waiting on you), open (also working, or its
    DM copy still being made or cleared), or all."""
    waiting = TaskCard.id.in_(select(Item.task).where(Item.state == 'awaiting_owner'))
    if show == 'you':
        return and_(CASES, or_(TaskCard.phase.in_(_ASKING), waiting))
    if show == 'open':
        slash = func.instr(TaskCard.copied, '/')  # copied is '81/144': still filling while the halves differ
        filling = and_(slash > 0, func.substr(TaskCard.copied, 1, slash - 1) != func.substr(TaskCard.copied, slash + 1))
        busy = or_(TaskCard.clearing != '', filling)
        return and_(CASES, or_(TaskCard.phase.in_(_OPEN), waiting, busy))
    return CASES


class Case(Task):
    """A case with where it stands by the filters' own SQL: what the page marks it by."""

    open: bool
    needs_you: bool


class CasePage(TypedDict):
    counts: dict[str, int]  # {'you', 'open', 'all'}: counted in the database
    cases: list[Case]  # the newest `limit` of the filter
    total: int  # how many the filter has


def find(name: str, words: str, limit: int) -> list[Task]:
    """The newest tasks whose title or asker holds every word (any case), without their ledger: the hub's search."""
    with _reading(name) as db:
        if db and 'requester' in db.columns:
            text = func.lower(TaskCard.title + ' ' + func.coalesce(TaskCard.requester, ''))
            match = and_(*(text.contains(w.lower(), autoescape=True) for w in words.split()))
            return _tasks(db, False, match, limit)
    return []


def cases(name: str, show: CaseShow, limit: int) -> CasePage:
    """A page of the companion's cases and the counts of every filter, read with COUNT queries (never every task)."""
    with _reading(name) as db:
        if db and {'party', 'phase', 'copied', 'clearing'} <= db.columns and 'items' in db.tables:
            counts = {
                f: int(db.s.scalar(select(func.count()).select_from(TaskCard).where(_case_where(f))) or 0)
                for f in ('you', 'open', 'all')
            }
            page = _tasks(db, True, _case_where(show), min(limit, 500)) if limit > 0 else []
            # each case's open and needs-you, by the filters' own SQL
            marks = select(TaskCard.id, _case_where('open'), _case_where('you'))
            flags = {
                i: (bool(o), bool(y)) for i, o, y in db.s.execute(marks.where(TaskCard.id.in_([t['id'] for t in page])))
            }
            out = [cast(Case, {**t, 'open': flags[t['id']][0], 'needs_you': flags[t['id']][1]}) for t in page]
            return {'counts': counts, 'cases': out, 'total': counts[show]}
    return {'counts': {'you': 0, 'open': 0, 'all': 0}, 'cases': [], 'total': 0}  # none, or too old to keep cases


def task(name: str, task_id: str) -> tuple[Task, list[Record]] | None:
    """One task with its ledger and conversation, and the polls the companion page reads; None when there is none."""
    with _reading(name) as db:
        found = _tasks(db, True, TaskCard.id == task_id, 1) if db and db.columns else []
        if db and found:
            return found[0], _polls(db.s) if 'polls' in db.tables else []
    return None


TaskKind = Literal['all', 'task', 'review', 'errand']
TaskOutcome = Literal['any', 'done', 'failed', 'working']
TASK_KINDS: tuple[TaskKind, ...] = ('all', 'task', 'review', 'errand')
TASK_OUTCOMES: tuple[TaskOutcome, ...] = ('any', 'done', 'failed', 'working')
_OUTCOME = {'done': ('done',), 'failed': ('failed',), 'working': ('working', 'waiting', 'paused')}


class Asker(TypedDict):
    name: str  # '' is the owner
    count: int


class TaskCounts(TypedDict):
    kind: dict[str, int]  # {'all', 'task', 'review', 'errand'}: under the outcome and who filters
    outcome: dict[str, int]  # {'any', 'done', 'failed', 'working'}: under the kind and who filters
    who: list[Asker]  # everyone who asked, over every task: you ('') first, then by name


class TaskPage(TypedDict):
    counts: TaskCounts
    tasks: list[Task]  # the filters' page, newest first, without ledgers
    total: int  # how many the filters have
    page: int  # the page sent: the last one when asked past it


def tasks(name: str, kind: TaskKind, outcome: TaskOutcome, who: str | None, page: int, limit: int) -> TaskPage:
    """A page of the companion's tasks (of a kind, by how it went, asked by `who`: '' is you, None anyone) and every
    filter's count over all of them, read with grouped COUNT queries (never every task)."""
    with _reading(name) as db:
        if db and {'kind', 'requester', 'status'} <= db.columns:
            asker = func.coalesce(TaskCard.requester, '')
            by_kind = [] if kind == 'all' else [TaskCard.kind == kind]
            by_outcome = [] if outcome == 'any' else [TaskCard.status.in_(_OUTCOME[outcome])]
            by_who = [] if who is None else [asker == who]

            def count_by(column: Any, *where: ColumnElement[bool]) -> dict[str, int]:
                q = select(column, func.count()).where(*where).group_by(column)
                return {str(k or ''): int(n) for k, n in db.s.execute(q)}

            kinds = count_by(TaskCard.kind, *by_outcome, *by_who)
            statuses = count_by(TaskCard.status, *by_kind, *by_who)
            asked = count_by(asker)
            counts: TaskCounts = {
                'kind': {'all': sum(kinds.values())} | {k: kinds.get(k, 0) for k in TASK_KINDS[1:]},
                'outcome': {'any': sum(statuses.values())}
                | {o: sum(statuses.get(s, 0) for s in shown) for o, shown in _OUTCOME.items()},
                'who': [{'name': n, 'count': asked[n]} for n in sorted(asked, key=lambda n: (n != '', n.casefold()))],
            }
            total = counts['kind'][kind]
            at = max(0, min(page, (total - 1) // limit)) if limit > 0 else 0
            filters = [*by_kind, *by_outcome, *by_who]
            found = _tasks(db, False, and_(*filters) if filters else None, limit, at * limit) if limit > 0 else []
            return {'counts': counts, 'tasks': found, 'total': total, 'page': at}
    none: TaskCounts = {
        'kind': dict.fromkeys(TASK_KINDS, 0),
        'outcome': dict.fromkeys(TASK_OUTCOMES, 0),
        'who': [],
    }
    return {'counts': none, 'tasks': [], 'total': 0, 'page': 0}  # none, or too old to say who asked
