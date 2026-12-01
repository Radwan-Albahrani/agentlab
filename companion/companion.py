"""Bot <-> hub contract. Folder <data>/companions/<name>/ (COMPANION_DATA), mounted into the hub:

companion.db  SQLite (WAL); bot writes, hub reads only; never trimmed. The tables as models: tables.py.
  events(id, at, kind, title, task, "to", detail, ok)   append-only
  tasks(id, title, kind, requester, status, waiting, outcome, started, ended, thread, slack, source, updated,
        resumes_at, started_by, via, approved_by, party, phase, case_link, project, route_by, route_why) upserted,
        never deleted. project: the T3 project its chat started in; route_by: why (bot/projects.py BY: repo | named |
        channel | thread | topic | default | checkout | earlier); route_why: the evidence, for people.
    kind: task | errand | review. party: owner | colleague | errand (who the conversation is with).
    phase: the task's state machine (bot/machine.py): working | waiting_owner | waiting_answer | paused | answered |
      nothing_to_do | stopped | failed. case_link: the owner's case thread in Slack ('' without a case).
    The audit: started_by (a name; '' = the owner), via (how: "in #general", "in a DM", "from the hub", "in the
      requests channel"...), approved_by (a name, when someone approved it before it started).
    status: working | waiting ("waiting" says for what) | paused (usage limit; resumes_at: epoch or '') | done |
      failed | stopped
  items(id, task, seq, kind, state, at, data, updated)   upserted; the ledger (bot/ledger.py): every message in and
    out of a task and everything waiting on the owner. kind: in | final | message | edit | approval | credential |
    poll_change | review. state: that kind's state machine. data JSON (bot/ledger.py SHOWN): by, to, label, text, files,
    private, note, ref, action, details, side, question, where, history [[state, at, note]], attachments [{name,
    state: ready | held | sent | failed | withheld, note}] (an outgoing message's files, fsm.ATTACHMENT).
  polls(id, task, open, closes, data, updated)   upserted; data JSON: question, channel,
    link, multiple, closed, options [{label, votes, voters [{name, avatar}]}]
  pulls(id, repo, number, updated, data)   replaced on each re-read;
    data JSON: title, url, author, avatar, labels, additions, deletions, ci, review (latest)
  store(key, value, updated)   bot's own state as JSON; hub ignores it
heartbeat.json        {"name", "agent", "at", "since", "app", "connected", "mode", "workspace", "channels", "people",
                      "github"}; app: the chat app, "slack" | "telegram" (older companions wrote it as "kind", none at all meant slack);
                      workspace: the app's URL ('' if none);
                      channels: [{"id", "name", "member"}] (member: bot can post);
                      people: [{"id", "name", "avatar"}] the options of "people" settings;
                      github: {"ready", "bot", "accounts", "at", "error", "people": [{"login", "avatar"}]}
settings-schema.json  [{"key", "label", "help", "type": "choice"|"bool"|"text"|"people"|"links",
                        "options": [{"value", "label", "help"}], "default", "when"?: {"<other key>": [values it shows for]}}];
                      people: a list of user ids; links: [{"github": login, "slack": user id}]
                      All ids (channels, people) are strings in the chat app's own format (Slack C0123/U0123, Telegram
                      numeric chat and user ids); the hub treats them as opaque.
                      text may name a "source" ("channels" | "github_people" | "github_repos"): the hub then offers a picker
settings.json         written by the hub; re-read on every setting() call
asks/<id>.json        written by the hub, removed by take_asks:
                      {"type": "ask", "text", "channel" (an id or ""), "review" (bool), "at"}
                      {"type": "poll", "poll", "multiple"?, "closes"? (epoch), "close"?}
                      {"type": "pulls"}: re-read open pull requests
                      {"type": "review", "repo", "number"}: review and QA that pull request"""

import copy
import json
import os
import threading
import time
from collections.abc import Iterable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from typing import Any, Literal, NotRequired, TypedDict, TypeVar

from alembic.autogenerate import compare_metadata
from alembic.migration import MigrationContext
from alembic.operations import Operations
from pydantic import ConfigDict, TypeAdapter, with_config
from sqlalchemy import Column, Engine, create_engine, delete, event, select
from sqlalchemy.dialects.sqlite import insert
from sqlalchemy.orm import Session, sessionmaker

from tables import (
    Base,
    CardRow,
    Decision,
    DecisionRow,
    Event,
    Item,
    ItemRow,
    LineRow,
    Poll,
    PollRow,
    Pull,
    PullRow,
    Stored,
    TaskCard,
    ThreadLine,
)


class Choice(TypedDict):
    value: str
    label: str
    help: NotRequired[str]


class Field(TypedDict):
    """One setting in settings-schema.json (the hub renders it)."""

    key: str
    label: str
    help: str
    type: Literal['choice', 'bool', 'text', 'people', 'links']
    default: Any
    options: NotRequired[list[Choice]]
    when: NotRequired[dict[str, list[str]]]
    source: NotRequired[Literal['channels', 'github_people', 'github_repos']]
    # the hub's settings groups: who can use it, pull request reviews, where it posts; anything else is "advanced"
    group: NotRequired[Literal['who', 'reviews', 'posts', 'advanced']]


@with_config(ConfigDict(extra='forbid'))
class HubAsk(TypedDict, total=False):
    """An asks/<id>.json the hub wrote; no type: a task to start (see the module docstring)."""

    type: Literal['poll', 'pulls', 'channels', 'review', 'replay', 'decide', 'remirror']
    text: str
    channel: str
    review: bool
    at: float
    poll: str
    multiple: bool
    closes: float
    close: bool
    repo: str
    number: int
    decision: str  # decide: a DecisionRow id
    approve: bool  # decide: the owner's yes or no
    task: str  # remirror: the case's task key
    older: list[str]  # remirror: older copy threads' heads to delete too (same DM)


HUB_ASK: TypeAdapter[HubAsk] = TypeAdapter(HubAsk)
Row = TypeVar('Row', CardRow, ItemRow, PollRow, LineRow)


def write_atomic(path: str, text: str, mode: int | None = None) -> None:
    """text to path through path.tmp, so a reader never sees half a file. mode: set on the tmp before anything is
    written, so a private file is never readable by others; None: a new file's usual mode."""
    tmp = path + '.tmp'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o666 if mode is None else mode)
    with open(fd, 'w', encoding='utf-8') as f:
        if mode is not None:
            os.fchmod(fd, mode)  # a leftover tmp keeps its old mode
        f.write(text)
    os.replace(tmp, path)


def write_json(path: str, data: object, indent: int | None = None) -> None:
    """data as JSON, non-ASCII kept as it is (people read these files)."""
    write_atomic(path, json.dumps(data, indent=indent, ensure_ascii=False))


def read_json(path: str, default: Any) -> Any:
    """The JSON in path; default when it is missing or not JSON."""
    try:
        with open(path, encoding='utf-8') as f:
            return json.load(f)
    except OSError, ValueError:
        return default


def engine_for(path: str) -> Engine:
    """companion.db in WAL mode, shared by the bot's threads; JSON kept readable (no \\u escapes)."""
    engine = create_engine(
        f'sqlite:///{path}',
        connect_args={'check_same_thread': False},
        json_serializer=lambda v: json.dumps(v, ensure_ascii=False),
    )

    @event.listens_for(engine, 'connect')
    def _wal(dbapi_conn: Any, _record: Any) -> None:
        dbapi_conn.execute('pragma journal_mode=wal')  # SQLAlchemy has no API for the journal mode

    return engine


def migrate(engine: Engine) -> None:
    """Create what is missing: new tables, and columns added since an older db was made (never drops anything)."""
    Base.metadata.create_all(engine)
    with engine.begin() as conn:
        ops = Operations(MigrationContext.configure(conn))
        for diff in compare_metadata(ops.migration_context, Base.metadata):
            if isinstance(diff, tuple) and diff[0] == 'add_column':
                _, _schema, table, column = diff
                ops.add_column(table, Column(column.name, column.type, server_default=column.server_default))


class Companion:
    def __init__(self, name: str, agent: str, folder: str, schema: Iterable[Field] = ()) -> None:
        self.name, self.agent, self.dir = name, agent, folder
        self.since = time.time()
        self.schema = list(schema)
        self._settings: dict[str, Any] = {}
        self._mtime: float | None = None
        self._cards: dict[str, object] = {}  # id -> the row last written, to skip unchanged ones
        self._lock = threading.Lock()
        self.asks_dir = os.path.join(folder, 'asks')
        os.makedirs(self.asks_dir, exist_ok=True)
        self.engine = engine_for(os.path.join(folder, 'companion.db'))
        migrate(self.engine)
        self._sessions = sessionmaker(self.engine, expire_on_commit=False)
        write_json(os.path.join(folder, 'settings-schema.json'), self.schema)

    @contextmanager
    def session(self) -> Iterator[Session]:
        """One transaction, committed on success (writes are serialised: SQLite has one writer)."""
        with self._lock, self._sessions.begin() as s:
            yield s

    def setting(self, key: str) -> Any:
        """settings.json value if valid, else the schema default."""
        p = os.path.join(self.dir, 'settings.json')
        try:
            m = os.path.getmtime(p)
            if m != self._mtime:
                with open(p) as f:
                    self._settings, self._mtime = json.load(f), m
        except OSError, ValueError:
            self._settings, self._mtime = {}, None
        field = next((f for f in self.schema if f['key'] == key), None)
        if field is None:
            raise KeyError(key)
        value = self._settings.get(key, field['default'])
        if field['type'] == 'choice' and value not in [o['value'] for o in field.get('options', [])]:
            return field['default']
        if field['type'] == 'bool':
            return bool(value)
        if field['type'] == 'people':
            return [str(u) for u in value] if isinstance(value, list) else []
        if field['type'] == 'links':
            pairs = value if isinstance(value, list) else []
            return [
                {'github': str(p['github']).strip(), 'slack': str(p['slack']).strip()}
                for p in pairs
                if isinstance(p, dict) and str(p.get('github') or '').strip() and str(p.get('slack') or '').strip()
            ]
        return value

    def set_settings(self, values: Mapping[str, Any]) -> None:
        """Write values into settings.json (the hub's file: read, merge, replace whole), keeping the others."""
        if not values:
            return
        p = os.path.join(self.dir, 'settings.json')
        write_json(p, {**read_json(p, {}), **values})
        self._mtime = None

    def take_asks(self) -> list[HubAsk]:
        """The hub's asks, oldest first, checked; each file is removed as taken (one that doesn't parse too)."""
        out = []
        for name in sorted(os.listdir(self.asks_dir)):
            if not name.endswith('.json'):  # half-written .tmp
                continue
            path = os.path.join(self.asks_dir, name)
            try:
                with open(path, 'rb') as f:
                    out.append(HUB_ASK.validate_json(f.read()))
            except ValueError:  # not JSON, or not an ask (pydantic's ValidationError is a ValueError)
                pass
            os.remove(path)
        return out

    def heartbeat(self, **extra: object) -> None:
        write_json(
            os.path.join(self.dir, 'heartbeat.json'),
            {'name': self.name, 'agent': self.agent, 'at': time.time(), 'since': self.since, **extra},
        )

    def _changed(self, prefix: str, rows: Sequence[Row]) -> list[Row]:
        """Deep copies, taken before the write: the bot changes rows in place from other threads, so what is
        written and what `_remember` keeps must be the same snapshot."""
        return [copy.deepcopy(r) for r in rows if self._cards.get(prefix + r['id']) != r]

    def _remember(self, prefix: str, rows: Sequence[Row]) -> None:
        """`rows` are `_changed`'s snapshots, kept as they are."""
        self._cards.update({prefix + r['id']: r for r in rows})

    def tasks(self, cards: Sequence[CardRow]) -> None:
        """Upsert changed task cards (every value stored as text)."""
        changed = self._changed('', cards)
        if not changed:
            return
        now = time.time()
        with self.session() as s:
            _upsert(s, TaskCard, [{**{k: str(v or '') for k, v in c.items()}, 'updated': now} for c in changed])
        self._remember('', changed)

    def items(self, rows: Sequence[ItemRow]) -> None:
        """Upsert changed ledger items."""
        changed = self._changed('item:', rows)
        if not changed:
            return
        now = time.time()
        with self.session() as s:
            _upsert(s, Item, [{**r, 'updated': now} for r in changed])
        self._remember('item:', changed)

    def lines(self, rows: Sequence[LineRow], whole: str | None = None) -> None:
        """Upsert changed thread messages of the cases (bot/mirror.py). `whole`: these rows are that case's whole
        conversation (the app gave all of it), so its other stored rows are gone and removed."""
        changed = self._changed('line:', rows)
        now = time.time()
        with self.session() as s:
            if changed:
                _upsert(s, ThreadLine, [{**r, 'updated': now} for r in changed])
            if whole is not None:
                keep = {r['id'] for r in rows}
                stale = [i for i in s.scalars(select(ThreadLine.id).where(ThreadLine.task == whole)) if i not in keep]
                if stale:
                    s.execute(delete(ThreadLine).where(ThreadLine.id.in_(stale)))
                for i in stale:
                    self._cards.pop('line:' + i, None)
        self._remember('line:', changed)

    def polls(self, polls: Sequence[PollRow]) -> None:
        """Upsert changed poll cards: id, task, open and closes as columns, the rest as data."""
        changed = self._changed('poll:', polls)
        if not changed:
            return
        now = time.time()
        rows = [
            {
                'id': p['id'],
                'task': p['task'],
                'open': p['open'],
                'closes': p['closes'],
                'data': {
                    'closed': p['closed'],
                    'question': p['question'],
                    'channel': p['channel'],
                    'link': p['link'],
                    'multiple': p['multiple'],
                    'options': p['options'],
                },
                'updated': now,
            }
            for p in changed
        ]
        with self.session() as s:
            _upsert(s, Poll, rows)
        self._remember('poll:', changed)

    def decisions(self, rows: Sequence[DecisionRow]) -> None:
        """Replace what waits for the owner (and how the hub's answers turned out) if anything changed."""
        rows = copy.deepcopy(list(rows))  # snapshot before the write (see _changed)
        if self._cards.get('decisions') == rows:
            return
        own = ('id', 'kind', 'state', 'at')
        with self.session() as s:
            s.execute(delete(Decision))
            s.add_all(
                Decision(
                    id=r['id'],
                    kind=r['kind'],
                    state=r['state'],
                    at=r['at'],
                    data={k: v for k, v in r.items() if k not in own},
                )
                for r in rows
            )
        self._cards['decisions'] = rows

    def pulls(self, pulls: Sequence[PullRow]) -> None:
        """Replace the pull request list if anything changed: id, repo, number, updated as columns, the rest as data."""
        pulls = copy.deepcopy(list(pulls))  # snapshot before the write (see _changed)
        if self._cards.get('pulls') == pulls:
            return
        own = ('id', 'repo', 'number', 'updated')
        with self.session() as s:
            s.execute(delete(Pull))
            s.add_all(
                Pull(
                    id=p['id'],
                    repo=p['repo'],
                    number=p['number'],
                    updated=p['updated'],
                    data={k: v for k, v in p.items() if k not in own},
                )
                for p in pulls
            )
        self._cards['pulls'] = pulls

    def event(
        self,
        kind: str,
        title: str,
        task: str | None = None,
        to: str | None = None,
        detail: object = '',
        ok: bool = True,
    ) -> None:
        with self.session() as s:
            s.add(
                Event(
                    at=time.time(),
                    kind=kind,
                    title=str(title)[:200],
                    task=task,
                    to=to,
                    detail=str(detail or '')[:4000],
                    ok=bool(ok),
                )
            )

    def store_all(self) -> dict[str, Any]:
        """Every stored record, as the JSON it was saved as (bot/state.py checks it)."""
        with self.session() as s:
            return {r.key: r.value for r in s.scalars(select(Stored))}

    def store_put(self, items: Mapping[str, object]) -> None:
        if not items:
            return
        now = time.time()
        with self.session() as s:
            _upsert(s, Stored, [{'key': k, 'value': v, 'updated': now} for k, v in items.items()])

    def store_delete(self, keys: Iterable[str]) -> None:
        with self.session() as s:
            s.execute(delete(Stored).where(Stored.key.in_(list(keys))))


def _upsert(s: Session, model: type[Base], rows: list[dict[str, Any]]) -> None:
    """Insert rows, replacing any with the same primary key."""
    stmt = insert(model)
    table = model.__table__
    keys = [c.name for c in table.primary_key]
    s.execute(
        stmt.on_conflict_do_update(
            index_elements=keys, set_={c.name: stmt.excluded[c.name] for c in table.columns if c.name not in keys}
        ),
        rows,
    )
