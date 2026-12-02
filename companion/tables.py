"""Bot <-> hub contract: every file the bot (companion.py) and the hub (hub/store/companions.py) share, typed here.
Folder <data>/companions/<name>/ (COMPANION_DATA), mounted into the hub:

companion.db  SQLite (WAL); bot writes, hub reads only; never trimmed. Its tables are the models below.
  events(id, at, kind, title, task, "to", detail, ok)   append-only
  tasks: TaskCard's columns, upserted, never deleted (CardRow says what each holds)
  items(id, task, seq, kind, state, at, data, updated)   upserted; the ledger (bot/ledger.py): every message in and
    out of a task and everything waiting on the owner. kind: ItemKind; state: that kind's state machine (ItemState).
    data JSON: only what may be shown (bot/ledger.py SHOWN): by, to, label, text, files, private, note, ref, action,
    details, side, question, where, history [[state, at, note]], attachments [{name, state: FileState, note}].
  thread(id, task, at, data, updated)   a case's thread as it stands in the chat app (LineData)
  polls(id, task, open, closes, data, updated)   upserted; data: the rest of PollRow
  pulls(id, repo, number, updated, data)   replaced on each re-read; data: the rest of PullRow
  decisions(id, kind, state, at, data)   replaced when changed; data: the rest of DecisionRow
  channels(app, state, detail, since, link, updated, features)   replaced when changed: one row per chat app it runs
    or waits to set up, its connection (ChannelState, bot/fsm.py CHANNEL) and the features its app can do ([Field])
  store(key, value, updated)   bot's own state as JSON; hub ignores it
config.db             SQLite (rollback journal, not WAL: the bot opens it read-only); hub writes
                      (hub/store/companion_config.py), bot reads only (Companion.config). Its tables are ConfigBase's:
  channel_settings(app, home, paused, updated, by)   what the owner set per chat app; one home at most
  notice_prefs(kind, dest, updated, by)   where each kind of notice to the owner goes (policy.py)
  routing_rules(id, position, enabled, match, action, note, updated, by)   ordered when/then rules (policy.Rule)
  instructions(scope, text, updated, by)   the owner's instructions: 'companion' (everywhere) or one app's
  channel_features(app, feature, value, updated, by)   a feature the owner turned on or off for one app
heartbeat.json        Heartbeat: written every few seconds (its mtime is the container's healthcheck)
settings-schema.json  [Field]: the settings the hub renders. people: a list of user ids; links: [{"github": login,
                      "slack": user id}]. All ids (channels, people) are strings in the chat app's own format (Slack
                      C0123/U0123, Telegram numeric chat and user ids, WhatsApp JIDs); the hub treats them as opaque.
settings.json         {key: value}: written by the hub (and the host for an agent's request, the bot when a channel is
                      renamed), all in settings_rule.dumps' format; each value checked by settings_rule.normalise
asks/<id>.json        HubAsk: written by the hub, removed by Companion.take_asks
whatsapp-link.json    WhatsappLink (0600): what the hub shows the owner to link their phone, while a hub ask to link it
                      runs (Companion.whatsapp_link); removed once linked or given up
The runner's status.json (<agent workspace>/.companion/<name>/, base/run.py) is RunnerStatus."""

from typing import Any, Literal, NotRequired, TypedDict

from sqlalchemy import JSON, Boolean, Float, Index, Integer, String, Text, text
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

# The task's state machine (bot/machine.py PHASES)
Phase = Literal[
    'working', 'waiting_owner', 'waiting_answer', 'paused', 'answered', 'nothing_to_do', 'stopped', 'failed'
]  # fmt: skip
# Why a task's chat started in its project (bot/projects.py BY)
RouteBy = Literal['repo', 'named', 'channel', 'thread', 'topic', 'default', 'checkout', 'earlier']
ItemKind = Literal['in', 'final', 'message', 'edit', 'approval', 'credential', 'poll_change', 'review']
ItemState = Literal[
    'received', 'awaiting_owner', 'approved', 'sent', 'silent', 'applied', 'refused', 'rejected', 'replaced', 'withdrawn',
    'failed', 'dry_run', 'lost',
]  # fmt: skip  # ledger.py: STATES per kind, MOVES between them
FileState = Literal['ready', 'held', 'sent', 'failed', 'withheld']  # an attachment's (fsm.ATTACHMENT)
# What the owner decides: an errand's change, a reply to the person it's for, a post or an edit of one, a login to
# send, an ask from the requests channel, a product update draft.
DecisionKind = Literal['approval', 'reply', 'post', 'edit', 'login', 'request', 'draft']
# waiting: on the owner; deciding: the hub answered and the companion is acting on it; approved, declined: done;
# stale: it was no longer waiting (decided in the chat app, replaced, withdrawn); failed: acting on it failed
DecisionState = Literal['waiting', 'deciding', 'approved', 'declined', 'stale', 'failed']
# A chat app's connection (bot/fsm.py CHANNEL): needs_setup: its required secrets are missing; pairing: waiting for
# the owner (Telegram: press Start on the bot; WhatsApp: link their phone, its detail says why: not linked, linking,
# logged out); connecting: starting or reconnecting; live; down: lost, retrying (WhatsApp: also banned, locked, or its
# bridge not answering); paused: the owner turned it off
ChannelState = Literal['needs_setup', 'pairing', 'connecting', 'live', 'down', 'paused']


class Base(DeclarativeBase):
    type_annotation_map = {dict[str, Any]: JSON, Any: JSON}  # noqa: RUF012 (SQLAlchemy reads it from the class)


class Event(Base):
    """Something that happened, for the hub's activity: append-only."""

    __tablename__ = 'events'
    __table_args__ = (Index('events_at', 'at'), Index('events_kind', 'kind', 'at'))

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    at: Mapped[float] = mapped_column(Float)
    kind: Mapped[str | None] = mapped_column(Text)
    title: Mapped[str | None] = mapped_column(Text)
    task: Mapped[str | None] = mapped_column(Text)
    to: Mapped[str | None] = mapped_column('to', Text)
    detail: Mapped[str | None] = mapped_column(Text)
    ok: Mapped[bool] = mapped_column(Boolean, default=True, server_default='1')


class TaskCard(Base):
    """A task as the hub shows it (bot/publish.py card): upserted, never deleted."""

    __tablename__ = 'tasks'
    __table_args__ = (Index('tasks_started', 'started'),)

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    title: Mapped[str] = mapped_column(Text, default='')
    kind: Mapped[str] = mapped_column(Text, default='')
    requester: Mapped[str] = mapped_column(Text, default='')
    status: Mapped[str] = mapped_column(Text, default='')
    waiting: Mapped[str] = mapped_column(Text, default='')
    outcome: Mapped[str] = mapped_column(Text, default='')
    started: Mapped[str] = mapped_column(Text, default='')
    ended: Mapped[str] = mapped_column(Text, default='')
    thread: Mapped[str] = mapped_column(Text, default='')
    slack: Mapped[str] = mapped_column(Text, default='')
    source: Mapped[str] = mapped_column(Text, default='')
    updated: Mapped[float | None] = mapped_column(Float)
    resumes_at: Mapped[str] = mapped_column(Text, default='')
    started_by: Mapped[str] = mapped_column(Text, default='')
    via: Mapped[str] = mapped_column(Text, default='')
    approved_by: Mapped[str] = mapped_column(Text, default='')
    party: Mapped[str] = mapped_column(Text, default='')
    phase: Mapped[str] = mapped_column(Text, default='')
    case_link: Mapped[str] = mapped_column(Text, default='')
    project: Mapped[str] = mapped_column(Text, default='')
    route_by: Mapped[str] = mapped_column(Text, default='')
    route_why: Mapped[str] = mapped_column(Text, default='')
    # a long case, summarized (bot/summary.py)
    summary: Mapped[str] = mapped_column(Text, default='', server_default='')
    # a case's copy thread: '81/144' messages copied; an old one being deleted: '700/8685' ('' when none)
    copied: Mapped[str] = mapped_column(Text, default='', server_default='')
    clearing: Mapped[str] = mapped_column(Text, default='', server_default='')


class ThreadLine(Base):
    """One message of a case's thread as it stands in the chat app (bot/mirror.py): the hub's case shows the same
    conversation as the owner's copy thread, whatever became of each copy."""

    __tablename__ = 'thread'
    __table_args__ = (Index('thread_task', 'task', 'at'),)

    id: Mapped[str] = mapped_column(Text, primary_key=True)  # <task key>|<message ts>
    task: Mapped[str] = mapped_column(Text)
    at: Mapped[float] = mapped_column(Float)
    data: Mapped[dict[str, Any]] = mapped_column(JSON)
    updated: Mapped[float | None] = mapped_column(Float)


CARD = tuple(c.key for c in TaskCard.__table__.columns if c.key != 'updated')


class Item(Base):
    """A ledger item (bot/ledger.py): every message in and out of a task and what waits on the owner."""

    __tablename__ = 'items'
    __table_args__ = (Index('items_task', 'task', 'seq'),)

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    task: Mapped[str] = mapped_column(Text)
    seq: Mapped[int] = mapped_column(Integer)
    kind: Mapped[str] = mapped_column(Text)
    state: Mapped[str] = mapped_column(Text)
    at: Mapped[float] = mapped_column(Float)
    data: Mapped[dict[str, Any]] = mapped_column(JSON)
    updated: Mapped[float | None] = mapped_column(Float)


class Decision(Base):
    """Something waiting for the owner's yes or no, or how one the hub answered turned out (bot/decisions.py)."""

    __tablename__ = 'decisions'

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    kind: Mapped[DecisionKind] = mapped_column(Text)  # stored as text; only Companion.decisions writes it
    state: Mapped[DecisionState] = mapped_column(Text)
    at: Mapped[float] = mapped_column(Float)
    data: Mapped[dict[str, Any]] = mapped_column(JSON)


class DecisionRow(TypedDict):
    """A decision as the hub shows it; `id` is what the hub answers with."""

    id: str
    kind: DecisionKind
    state: DecisionState
    at: float  # when it was asked
    title: str
    body: str  # Markdown: what would go out, or what would change
    who: str  # who it is for or from ('' when it's the owner's own)
    task: str  # its task's key ('' for an ask or a draft)
    yes: str  # the buttons' words, as in the chat app
    no: str
    result: str  # how a hub answer turned out
    change: bool  # it takes a "change it" instruction instead of a yes or no


class ChannelRow(Base):
    """One chat app of the companion and its connection (bot/publish.py): replaced when changed."""

    __tablename__ = 'channels'

    app: Mapped[str] = mapped_column(Text, primary_key=True)
    state: Mapped[ChannelState] = mapped_column(Text)  # stored as text; only Companion.channels writes it
    detail: Mapped[str] = mapped_column(Text, default='')
    since: Mapped[float] = mapped_column(Float)
    link: Mapped[str] = mapped_column(Text, default='')
    updated: Mapped[float | None] = mapped_column(Float)
    features: Mapped[list[dict[str, Any]] | None] = mapped_column(JSON)  # [Field]; None: written by an older bot


class ChannelData(TypedDict):
    """A chat app's connection as the hub shows it (bot/publish.py)."""

    app: str
    state: ChannelState
    detail: str  # why it is down or connecting, as the app said ('' when it didn't)
    since: float  # when it entered this state
    link: str  # the bot's own address (https://t.me/<bot>, the Slack workspace), '' before it connected
    features: list[Field]  # what the owner can turn on or off for it: the features its app can do (bot/chat.py)


class Poll(Base):
    """A poll the companion runs (bot/polls.py card)."""

    __tablename__ = 'polls'

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    task: Mapped[str] = mapped_column(Text)
    open: Mapped[bool] = mapped_column(Boolean)
    closes: Mapped[float | None] = mapped_column(Float)
    data: Mapped[dict[str, Any]] = mapped_column(JSON)
    updated: Mapped[float | None] = mapped_column(Float)


class Pull(Base):
    """An open pull request the companion can review: the list is replaced on each re-read."""

    __tablename__ = 'pulls'

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    repo: Mapped[str] = mapped_column(Text)
    number: Mapped[int] = mapped_column(Integer)
    updated: Mapped[str] = mapped_column(Text)
    data: Mapped[dict[str, Any]] = mapped_column(JSON)


class Stored(Base):
    """The bot's own state, one JSON document per key (bot/state.py); the hub ignores it."""

    __tablename__ = 'store'

    key: Mapped[str] = mapped_column(String, primary_key=True)
    value: Mapped[Any] = mapped_column(JSON, nullable=False)
    updated: Mapped[float | None] = mapped_column(Float)


# The rows the bot publishes, as dicts: what Companion.tasks/items/polls/pulls take and what the hub reads back.

TaskStatus = Literal['working', 'waiting', 'paused', 'done', 'failed', 'stopped']  # the hub's coarse status


class CardRow(TypedDict):
    """A task as the hub shows it (bot/publish.card); every value is stored as text."""

    id: str
    title: str
    kind: Literal['task', 'errand', 'review']
    requester: str
    status: TaskStatus  # waiting: `waiting` says for what; paused: a usage limit
    waiting: str
    outcome: str
    started: str
    ended: str
    thread: str
    slack: str
    source: str
    resumes_at: float | str  # epoch while paused with a known reset, else ''
    # the audit: who started it (a name; '' = the owner), how ("in #general", "from the hub"...), who approved it first
    started_by: str
    via: str
    approved_by: str
    party: str  # who the conversation is with: owner | colleague | errand
    phase: Phase
    case_link: str  # the owner's case thread in the chat app ('' without a case)
    project: str  # the T3 project its chat started in
    route_by: RouteBy
    route_why: str  # the evidence, for people
    summary: str
    copied: str  # '81/144': messages copied into the case's copy thread ('' outside cases)
    clearing: str  # '700/8685': an old copy thread being deleted ('' when none)


LineKind = Literal['person', 'owner', 'companion', 'app']  # who wrote a thread message
LineState = Literal['said', 'edited', 'deleted']
LineSide = Literal['thread', 'private']  # the colleague's thread, or the owner's private one with the companion


class LineData(TypedDict):
    """What a thread message shows in the hub (ThreadLine.data)."""

    ts: str
    who: str
    kind: LineKind
    avatar: str  # a picture URL, or ''
    app: str  # 'slack' | 'telegram' | 'whatsapp'
    where: str  # '#agentify-demo', 'DM with Leafy'
    text: str  # Markdown, mentions as @Name
    files: list[str]  # file names
    state: LineState
    link: str  # opens the message in its app, or ''
    # the colleague's thread, or the owner's private thread with the companion (two-thread cases only: an older case's
    # one thread mixes copies with private talk, so its private side is the ledger's private items)
    side: LineSide
    markup: Literal['markdown', 'slack']  # how the text is written: Markdown, or Slack's own mrkdwn


class LineRow(TypedDict):
    """A thread message as the bot publishes it (bot/mirror.lines)."""

    id: str
    task: str
    at: float
    data: LineData


class ItemRow(TypedDict):
    """A ledger item as the hub stores it (bot/ledger.rows): data holds only what may be shown."""

    id: str
    task: str
    seq: int
    kind: ItemKind
    state: ItemState
    at: float
    data: dict[str, Any]


class Voter(TypedDict):
    name: str
    avatar: str


class Option(TypedDict):
    label: str
    votes: int
    voters: list[Voter]


class PollRow(TypedDict):
    """A poll as the hub shows it (bot/polls.card)."""

    id: str
    task: str
    open: bool
    closes: float
    closed: float | None
    question: str
    channel: str
    link: str
    multiple: bool
    options: list[Option]


class Label(TypedDict):
    name: str
    color: str


Ci = Literal['passing', 'failing', 'running', '']  # a PR's checks ('' when it has none)


class OpenPull(TypedDict):
    """An open pull request (reviewer/pulls.open_pulls), kept by the bot (State.pulls) and listed by the hub."""

    id: str
    repo: str
    number: int
    title: str
    url: str
    draft: bool
    author: str
    avatar: str
    labels: list[Label]
    additions: int
    deletions: int
    created: str
    updated: str
    head: str
    ci: Ci


class Counts(TypedDict):
    """A review's tally: its new findings, and the earlier ones it left open (open), each with how many block."""

    findings: int
    blocking: int
    open: int
    open_blocking: int
    qa: str


class ShownFinding(TypedDict):
    """A finding as the hub shows it (reviews._detail)."""

    title: str
    severity: str
    lane: str
    path: str
    line: int | None
    start_line: int | None
    body: str
    link: str
    excerpt: NotRequired[str]  # the diff lines it sits on (report.excerpt); reviews before it have none


class ShownQa(TypedDict):
    verdict: str
    text: str
    url: str


class Detail(TypedDict):
    """The short review the hub shows when a PR is opened (reviews._detail)."""

    findings: list[ShownFinding]
    qa: ShownQa
    review_url: str


class RunPos(TypedDict):
    """Where a PR stands in the current review batch."""

    n: int
    of: int
    done: bool


class PullReview(TypedDict, total=False):
    """A PR's latest review on the hub's list (bot/reviews.rows)."""

    status: TaskStatus | Literal['queued']  # its review task's status, or queued for a free slot
    outcome: str
    task: str
    head: str
    at: str
    url: str
    counts: Counts
    resumes_at: float | None
    detail: Detail
    run: RunPos


class PullRow(OpenPull):
    review: PullReview | None


# The files beside companion.db.


class ConfigBase(DeclarativeBase):
    """config.db's tables, apart from companion.db's (Base): the hub writes them, the bot reads them."""


class ChannelSetting(ConfigBase):
    """What the owner set for one chat app on the hub (a row exists once something was set)."""

    __tablename__ = 'channel_settings'
    __table_args__ = (Index('channel_settings_home', 'home', unique=True, sqlite_where=text('home = 1')),)

    app: Mapped[str] = mapped_column(Text, primary_key=True)
    home: Mapped[bool] = mapped_column(Boolean, default=False)  # where what belongs to no conversation goes
    paused: Mapped[bool] = mapped_column(Boolean, default=False)  # the owner turned it off
    updated: Mapped[float] = mapped_column(Float)
    by: Mapped[str] = mapped_column(Text, default='')  # who set it on the hub


class NoticePref(ConfigBase):
    """Where one kind of notice to the owner goes (policy.py; no row: where the work started)."""

    __tablename__ = 'notice_prefs'

    kind: Mapped[str] = mapped_column(Text, primary_key=True)  # policy.NoticeKind
    dest: Mapped[str] = mapped_column(Text)  # 'origin', 'home' or an app id
    updated: Mapped[float] = mapped_column(Float)
    by: Mapped[str] = mapped_column(Text, default='')


class RoutingRule(ConfigBase):
    """A routing rule (policy.Rule): when work matches, then an action; ordered by position."""

    __tablename__ = 'routing_rules'

    id: Mapped[str] = mapped_column(Text, primary_key=True)  # hex
    position: Mapped[int] = mapped_column(Integer)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    match: Mapped[dict[str, Any]] = mapped_column(JSON)  # policy.Match
    action: Mapped[dict[str, Any]] = mapped_column(JSON)  # policy.Action
    note: Mapped[str] = mapped_column(Text, default='')
    updated: Mapped[float] = mapped_column(Float)
    by: Mapped[str] = mapped_column(Text, default='')


class Instructions(ConfigBase):
    """The owner's standing instructions: the companion's (everywhere) or one chat app's (its conversations only)."""

    __tablename__ = 'instructions'

    scope: Mapped[str] = mapped_column(Text, primary_key=True)  # 'companion' or an app id
    text: Mapped[str] = mapped_column(Text, default='')
    updated: Mapped[float] = mapped_column(Float)
    by: Mapped[str] = mapped_column(Text, default='')


class ChannelFeature(ConfigBase):
    """A feature of one app's channel as the owner set it (its Field is in that app's channels row)."""

    __tablename__ = 'channel_features'

    app: Mapped[str] = mapped_column(Text, primary_key=True)
    feature: Mapped[str] = mapped_column(Text, primary_key=True)
    value: Mapped[Any] = mapped_column(JSON)
    updated: Mapped[float] = mapped_column(Float)
    by: Mapped[str] = mapped_column(Text, default='')


class ConfigSnapshot(TypedDict):
    """config.db as the bot reads it (Companion.config); a missing file or table reads as these defaults."""

    home: str  # the app the owner made home ('': none set, so its first app)
    paused: list[str]  # the apps the owner turned off
    notices: dict[str, str]  # {notice kind: destination} as stored; policy.prefs checks them
    rules: list[dict[str, Any]]  # routing_rules rows as stored (id, position, enabled, match, action, note)
    instructions: dict[str, str]  # {'companion' or an app id: text}
    features: dict[str, dict[str, Any]]  # {app: {feature: value}} as stored; settings_rule.normalise checks each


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
    when: NotRequired[dict[str, list[str]]]  # {other key: the values it shows for}
    source: NotRequired[Literal['channels', 'github_people', 'github_repos']]  # a text the hub offers a picker for
    # the hub's settings groups: who can use it, pull request reviews, where it posts; anything else is "advanced"
    group: NotRequired[Literal['who', 'reviews', 'posts', 'advanced']]


# poll: change an open poll; pulls: re-read open pull requests; channels: re-read the chat app's channels; review:
# review and QA a pull request; decide: the owner's yes or no on a DecisionRow; change: the owner's one-line change to
# a DecisionRow instead (`text`); remirror: copy a case's thread again; test: send the owner a test message on one
# chat app; whatsapp_link: link the owner's phone (a QR code, or with `phone` a pairing code)
AskType = Literal['poll', 'pulls', 'channels', 'review', 'decide', 'change', 'remirror', 'test', 'whatsapp_link']


class HubAsk(TypedDict, total=False):
    """An asks/<id>.json the hub wrote; without a type: a task to start (text, channel, review, at)."""

    type: AskType
    text: str  # a task to start; change: what to change
    channel: str  # an id, or '' for a channel the agent picks
    review: bool  # the owner sees its posts before they go out
    at: float
    poll: str
    multiple: bool
    closes: float  # epoch
    close: bool
    repo: str
    number: int
    decision: str  # decide, change: a DecisionRow id
    approve: bool  # decide: the owner's yes or no
    task: str  # remirror: the case's task key
    app: str  # test: the chat app to send it on
    phone: str  # whatsapp_link: the owner's number in international digits, for a pairing code ('' for a QR code)


# qr: a QR code to scan (a PNG data URI); code: an 8-character code to type on the phone; failed: why not (`error`)
WhatsappLinkState = Literal['qr', 'code', 'failed']


class WhatsappLink(TypedDict, total=False):
    """whatsapp-link.json: what the hub shows the owner to link their phone to the companion."""

    state: WhatsappLinkState
    qr: str  # qr: data:image/png;base64,...
    code: str  # code: as WhatsApp gave it
    expires: float  # epoch: the QR is renewed before then; the code is good until then
    error: str  # failed: what GOWA or WhatsApp said
    at: float  # when it was written


WHATSAPP_LINK = 'whatsapp-link.json'


class Channel(TypedDict):
    """A channel (Slack) or group (Telegram) the hub can pick and the agent can name (bot/chat.channels)."""

    id: str
    name: str
    member: bool  # the bot is in it, so it can post
    app: NotRequired[str]  # its chat app (bot/chat.channels adds it; a companion older than it doesn't)


class User(TypedDict):
    """A GitHub account."""

    login: str
    avatar: str


class GithubStatus(TypedDict):
    """The GitHub App as the hub shows it: ready once it listed the PRs."""

    ready: bool
    bot: str
    accounts: list[str]
    at: float
    error: str


class GithubBeat(GithubStatus):
    people: list[User]  # who can work on the reviewed repos: the options of "links" settings
    repos: list[str]


class Heartbeat(TypedDict, total=False):
    """heartbeat.json (bot/publish.py); a companion older than a key doesn't write it."""

    name: str
    agent: str  # the agent it works for
    at: float
    since: float  # when the bot started
    connected: bool  # every chat app's connection is up
    app: str  # its home chat app: 'slack' | 'telegram' | 'whatsapp' (the hub reads the config's)
    apps: list[str]  # every app it runs on
    connections: dict[str, bool]  # {app: connected}
    mode: str
    workspace: str  # the home app's URL ('' if none)
    channels: list[Channel]
    people: list[dict[str, str]]  # [{id, name, avatar}]: the options of "people" settings
    github: GithubBeat
    agent_up: bool  # it reaches the agent's T3


class RunnerStatus(TypedDict, total=False):
    """The runner's status.json (base/run.py, which keeps its own literals: it imports nothing of ours)."""

    name: str
    state: Literal['installing', 'starting', 'not configured', 'running', 'failed', 'stopped']
    since: float
    heartbeat: float | None  # heartbeat.json's `at` when last written
    version: str
    error: str
    updated: float
    waiting: list[str]  # its chat apps still missing required secrets: the bot runs without them
