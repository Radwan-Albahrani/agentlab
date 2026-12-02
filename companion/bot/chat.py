"""The chat apps the companion lives in: one interface, a transport per app (bot/slack.py; bot/telegram.py;
bot/whatsapp.py).

COMPANION_APPS (config.APP_IDS, read once) lists the apps it runs, its main app first; each id routes to its own app's
transport (see "the apps" below). Everything outside the transport modules talks to the chat apps only through this module: no Slack SDK calls, Block Kit, `<@U..>`
or `<#C..>` markup, Slack id shapes (a DM is not "starts with D") or Telegram Bot API calls anywhere else. Slack-only
features reach the Slack transport through slack_module() (None on other apps); requests.py and errands.py are the
Slack-only modules, and slack_mirror.py renders the mirror's copies on Slack.

A transport is a module providing every function this module calls on a transport, with the same signatures, plus the
constants APP ('Slack' | 'Telegram' | 'WhatsApp': the app's name in messages and prompts), ACTS_AS_OWNER, HISTORY,
KNOWS_DELETIONS and GONE (the texts of its errors that mean a message is gone, for gone()). Optional ones (getattr
below) fall back as documented. It must not raise from a send (post, update, note_only, react): it logs, returns
None/False, and keeps the app's reason for last_error(); upload and update_caption raise instead. A caller that can't
go on without a send wraps it in must(), which raises RefusedError with that reason.

Ids are opaque strings, whatever the transport:
  channel  a conversation (Slack channel/DM id; Telegram chat id as a string; WhatsApp chat JID, `...@s.whatsapp.net`
           or `...@g.us`: every WhatsApp id holds an @, no other app's does)
  thread   a conversation inside a channel (Slack thread_ts; Telegram: a topic's message_thread_id in the bot's private
           chat, or the root message id of a reply chain in a group; WhatsApp: the ts of a reply chain's root). None =
           the channel itself.
  ts       one message (Slack ts; Telegram message_id as a string; WhatsApp: minted by the transport, since its message
           ids are not numbers). (channel, ts) identifies a message. Code compares ts values with float(), so a
           transport's ts must parse as a number that grows with time.
  user     a person (Slack U..; Telegram numeric user id as a string; WhatsApp phone JID)
State keys stay `key(channel, thread)` (bot/state.py); persisted field names (thread_ts, status_ts, ts...) are unchanged.

Text: `md` is plain Markdown (CommonMark + tables). No Slack markup: mention people with mention(uid), link with
[label](url), name a channel with channel_ref(channel). `note` is a small grey line (Slack context block; elsewhere a
footer), Markdown links allowed. `text` is the notification/fallback text. Emoji may be written as Slack-style shortcodes
(`:white_check_mark:`); each transport renders or drops them.

Buttons: tuples (action, label, value, style) (shapes.Button), style None | 'primary' | 'danger'. A press calls the
handler registered with on_action(action or compiled regex, handler) with an Action (shapes.Action):
  {'action', 'value', 'user', 'channel', 'ts' (the message holding the button), 'thread'}
The transport acknowledges the press itself; handlers only do the work (slow work through jobs.run_later).

Incoming messages reach the handler registered with on_message(handler) as a Message (shapes.Message):
  {'channel', 'ts', 'thread' (None for a top-level message), 'user', 'text' (readable, without the bot's mention: what
   ask(raw_text) gives), 'raw_text' (as the app sent it), 'files' (transport file descriptors for download()/fetch()),
   'mentioned' (addressed the bot), 'dm' (a private chat with the bot), 'bot' (sent by a bot), 'native' (the
   transport's own event, read only by Slack-only code; None elsewhere)}
Each transport drops bots' messages, edits, deletions and duplicates before calling the handler; an edit that adds the
bot's mention arrives once, as a new mentioned Message. Code hands `raw_text` around and makes it readable with ask()
(the person's words) or readable() (as written, mentions as @Name) where it shows or prompts with it.

Messages read back from the app (replies, thread_messages, and what transcript/lead_up take) are ThreadMessages
(shapes.ThreadMessage): {ts, user, name, text, raw_text, files, bot, me, mentioned, edited, deleted, notice, native}.
Shared code works from those fields alone; only Slack-only branches read 'native' (Slack's raw message).

on_change(fn): fn(channel, ts) whenever something in a conversation changes: after the bot posts, edits or uploads
(ts: the message, or the thread it went to), and when the app reports a message, anyone's, new, edited or deleted (ts:
its thread, else the message). The mirror (mirror.py) syncs a case's copy from it. Both transports must call it.

Capabilities (bools) let shared code skip what a transport can't do:
  ACTS_AS_OWNER  can read as the owner (Slack user token): errands, team and dry-run modes, tags on others' messages
  HISTORY        can fetch a thread's earlier messages from the app (Telegram keeps its own log instead)
  KNOWS_DELETIONS  reports deleted messages (Slack); where False, a message missing from replies() is only old
                 (the transport's log is capped), never deleted: the mirror then leaves its copies be
  PUBLIC_BOT     anyone can find the bot and write to it (Telegram): a stranger is refused once, wherever they write,
                 and never told who the owner is
  TOPICS         a private chat has topics, each a task's thread (Telegram): a message in one without a task starts one
  OWN_ACCOUNT    it is the owner's own account (WhatsApp, a linked device of their number): what it writes reads as
                 theirs, so it writes only in their self chat and in a chat they just called it in (the transport
                 enforces that), and only the owner's messages ever reach it
  REPLIES_ONLY   only a message with the trigger word or a reply to one of its messages reaches it (WhatsApp): its
                 prompts say "Reply to this message" (reply_here)
Optional functions (getattr below): keep(channel, thread), sent_at(msg), channel_ref(channel), paired() (the owner
has opened the bot: Telegram's Start; WhatsApp: linked their phone), pairing_detail() (what pairing still waits for),
connection_error() (why its connection is down).
"""

import re
import threading
from collections.abc import Callable, Iterable
from types import ModuleType
from typing import TYPE_CHECKING, Literal, cast, overload

from tables import Channel, Field

from . import config
from .shapes import Action, Button, Json, Message, ThreadMessage

Problem = tuple[str, str]  # (what is wrong, how to fix it), shown on the hub
OnAction = Callable[[Action], None]

# --- the apps ------------------------------------------------------------------------------------------------------
# A companion runs every app it has a connection for (config.APP_IDS, its main app first), each through its transport.
# Routing is explicit: a call about a conversation, a message or a person goes to that id's app (app_of: WhatsApp ids
# hold an @, Telegram's are numbers, Slack's letters and digits), so an answer goes back only where its message came
# in, never to the other apps. A call about none (the owner's DM with no task behind it, the bot's own name) takes
# `app`, else the home app (home(): the one the owner made home on the hub).

AppId = Literal['slack', 'telegram', 'whatsapp']
APP_IDS = cast(tuple[AppId, ...], config.APP_IDS)  # each checked below
MAIN_APP: AppId = APP_IDS[0]  # served on the main thread; its name is APP
_transports: dict[str, ModuleType] = {}
if TYPE_CHECKING:  # the types are Slack's; the others provide the same functions (tests/test_chat_slack.py)
    from . import slack as _t
else:
    for _app in APP_IDS:
        if _app == 'slack':
            from . import slack as _slack

            _transports['slack'] = _slack
        elif _app == 'telegram':
            from . import telegram as _telegram

            _transports['telegram'] = _telegram
        elif _app == 'whatsapp':
            from . import whatsapp as _whatsapp

            _transports['whatsapp'] = _whatsapp
        else:
            raise SystemExit(f'COMPANION_APPS: {_app!r} is not slack, telegram or whatsapp')
    _t = _transports[MAIN_APP]


# The apps the owner turned off on the hub, read once (pausing restarts the companion): loaded, so their ids still
# resolve, but not served, and every send to them is refused.
PAUSED: frozenset[str] = frozenset(a for a in config.paused() if a in _transports)


def home() -> AppId:
    """Where what belongs to no conversation reaches the owner: the app they made home on the hub while it runs here
    and isn't paused, else the main app."""
    made = config.home()
    return cast(AppId, made) if made in _transports and made not in PAUSED else MAIN_APP


def app_of(ident: str | None) -> AppId:
    """The app a channel, message thread or person id belongs to: WhatsApp's are JIDs (with an @), Telegram's numbers (a
    group's negative), Slack's letters and digits (C.., D.., U..); none at all means the home app."""
    if not ident:
        return home()
    if '@' in ident:
        return 'whatsapp'
    return 'telegram' if ident.lstrip('-').isdigit() else 'slack'


def _on(ident: str | None = None, app: str | None = None) -> ModuleType:
    """The transport of `ident`'s app (or of `app`); one not connected is an error, not a silent other app."""
    which = app or app_of(ident)
    t = _transports.get(which)
    if t is None:
        raise ValueError(f'{which} is not connected to this companion (it has {", ".join(APP_IDS)})')
    return t


APP: str = _t.APP  # the main app's name; app_name(where) names the app a conversation is in
# reading as the owner (errands, team mode) needs Slack's user token
ACTS_AS_OWNER: bool = bool(getattr(_transports.get('slack'), 'ACTS_AS_OWNER', False))


def acts_as_owner(where: str) -> bool:
    """Can it read this conversation as the owner (a Slack one, with the owner's token)?"""
    return ACTS_AS_OWNER and app_of(where) == 'slack'


def app_name(where: str | None = None) -> str:
    """'Slack' | 'Telegram' | 'WhatsApp': the name of the app a conversation (or person) is in, for messages and
    prompts."""
    return str(_on(where).APP)


def history(where: str | None = None) -> bool:
    """Can the app fetch this conversation's earlier messages (Slack); else only what the bot saw itself (Telegram)."""
    return bool(_on(where).HISTORY)


def knows_deletions(where: str) -> bool:
    """Does the app report deleted messages in this conversation (Slack)?"""
    return bool(_on(where).KNOWS_DELETIONS)


def public_bot(where: str) -> bool:
    """Can anyone find the bot and write to it in this conversation's app (Telegram), not only colleagues?"""
    return bool(_on(where).PUBLIC_BOT)


def topics(where: str) -> bool:
    """Is a private chat's thread in this conversation's app a topic, each a task's own (Telegram)?"""
    return bool(_on(where).TOPICS)


def replies_only(where: str) -> bool:
    """Does only a reply to one of its messages (or the trigger word) reach it in this conversation's app (WhatsApp)?"""
    return bool(getattr(_on(where), 'REPLIES_ONLY', False))


def reply_here(where: str, usual: str) -> str:
    """How a prompt in `where` says to answer it: "Reply to this message" where only that reaches it (replies_only),
    elsewhere `usual` ("Reply here", "Reply in this thread")."""
    return 'Reply to this message' if replies_only(where) else usual


def own_account(where: str) -> bool:
    """Is it the owner's own account in this conversation's app (WhatsApp), so what it writes there reads as theirs?"""
    return bool(getattr(_on(where), 'OWN_ACCOUNT', False))


def whatsapp_module() -> ModuleType | None:
    """The WhatsApp transport, for linking the owner's phone from the hub (asks.py); None when it doesn't run it."""
    return _transports.get('whatsapp')


def slack_module(where: str | None = None) -> ModuleType | None:
    """The Slack transport for the Slack-only features (owner token: errands, team mode; Block Kit layouts): for a
    conversation, only when it is a Slack one; without one, whenever Slack is connected. None otherwise."""
    if where is not None and app_of(where) != 'slack':
        return None
    return _transports.get('slack')


# --- connection ---------------------------------------------------------------------------------------------------


def connect() -> str:
    """Verify each app's bot token and learn who the bot is; returns the main app's workspace/bot URL ('' if none)."""
    out = ''
    for app, t in _transports.items():
        url = t.connect()
        out = url if app == MAIN_APP else out
    return out


def workspace(app: str | None = None) -> str:
    """The URL connect() learned for an app (the home app's by default; '' before it, or when the app has none)."""
    return str(_on(app=app or home()).workspace())


def check_setup() -> list[Problem]:
    """What each app's setup lacks (Slack: scopes its manifest asks for), each shown on the hub; [] when all is well."""
    return [p for t in _transports.values() for p in t.check_setup()]


def serve() -> None:
    """Receive every app's events until the process ends (Slack Socket Mode, Telegram long polling, WhatsApp's
    webhook), each app on a thread of its own; the main app's on this one. A paused app is not served. Blocks."""
    for app, t in _transports.items():
        if app != MAIN_APP and app not in PAUSED:
            threading.Thread(target=t.serve, name=f'serve-{app}', daemon=True).start()
    if MAIN_APP in PAUSED:
        threading.Event().wait()
    _t.serve()


def connected(app: str | None = None) -> bool:
    """Is an app's event connection up right now (without `app`: every app's but the paused ones)?"""
    if app:
        return bool(_on(app=app).connected())
    return all(t.connected() for a, t in _transports.items() if a not in PAUSED)


def paired(app: str) -> bool:
    """Has the owner opened the bot in this app (Telegram: pressed Start)? An app without that step always has."""
    fn = getattr(_on(app=app), 'paired', None)
    return bool(fn()) if fn else True


def pairing_detail(app: str) -> str:
    """What pairing still waits for, in the app's own words (WhatsApp: not linked, logged out); '' when it doesn't say."""
    fn = getattr(_on(app=app), 'pairing_detail', None)
    return str(fn()) if fn else ''


def reachable(app: str) -> bool:
    """Can a message reach the owner on this app now: it runs here, isn't paused, is connected and paired?"""
    return app in _transports and app not in PAUSED and connected(app) and paired(app)


def features(app: str) -> list[Field]:
    """The features the owner can turn on or off for this app: config.FEATURES whose capability its transport has."""
    t = _transports.get(app)
    return [f for cap, f in config.FEATURES.items() if t is not None and getattr(t, cap, False)]


def connection_error(app: str) -> str:
    """Why an app's connection is down, as its transport last saw it ('' when it doesn't say)."""
    fn = getattr(_on(app=app), 'connection_error', None)
    return str(fn()) if fn else ''


def connections() -> dict[str, bool]:
    """{app: connected} for the heartbeat: the hub shows each app's connection."""
    return {app: bool(t.connected()) for app, t in _transports.items()}


def on_message(handler: Callable[[Message], None]) -> Callable[[Message], None]:
    """Register the handler of every incoming message, whichever app it came in on (routing.route)."""
    for t in _transports.values():
        t.on_message(handler)
    return handler


@overload
def on_action(action: str | re.Pattern[str], handler: None = None) -> Callable[[OnAction], OnAction]: ...
@overload
def on_action(action: str | re.Pattern[str], handler: OnAction) -> OnAction: ...
def on_action(
    action: str | re.Pattern[str], handler: OnAction | None = None
) -> OnAction | Callable[[OnAction], OnAction]:
    """Register a button handler; usable as a decorator: @chat.on_action('poll_close')."""
    if handler is None:

        def register(h: OnAction) -> OnAction:
            for t in _transports.values():
                t.on_action(action, h)
            return h

        return register
    for t in _transports.values():
        t.on_action(action, handler)
    return handler


def on_change[F: Callable[[str, str], None]](fn: F) -> F:
    """fn(channel, ts) whenever a message changes, in any app (see the module docstring); usable as a decorator."""
    for t in _transports.values():
        t.on_change(fn)
    return fn


def replay(channel: str) -> None:
    """Hand on_message the private chat's messages the bot missed since its last reply (Slack: a DM it couldn't see
    until it could); a no-op where nothing is ever missed."""
    _on(channel).replay(channel)


# --- people and places --------------------------------------------------------------------------------------------


def owner(where: str | None = None, app: str | None = None) -> str:
    """The owner's user id in the app of `where` (a conversation or person; or `app`; else the home app); '' on WhatsApp
    before they linked it."""
    return config.owner_in(app or app_of(where))


def bot_user(app: str | None = None) -> str:
    return str(_on(app=app or home()).bot_user())


def name(uid: str) -> str:
    return str(_on(uid).name(uid))


def avatar(uid: str) -> str:
    """Small profile picture URL, or ''."""
    return str(_on(uid).avatar(uid))


def mention(uid: str) -> str:
    """Markdown that mentions (and notifies, where the app does) this person."""
    return str(_on(uid).mention(uid))


def find_user(text: str, where: str | None = None) -> tuple[str | None, str]:
    """(uid, '') for a name, @mention or id in the app of `where` (the home app by default); (None, why) when no one or
    several match."""
    found: tuple[str | None, str] = _on(where).find_user(text)
    return found


def colleagues() -> list[dict[str, str]]:
    """[{id, name, avatar}] the owner can pick on the hub (no bots, not the owner), every app's, sorted by name."""
    return sorted((p for t in _transports.values() for p in t.colleagues()), key=lambda p: p['name'].lower())


def dm_owner(where: str | None = None, app: str | None = None) -> str:
    """The owner's private channel with the bot, in the app of `where` (the conversation it is about), or `app`, else
    the home app: what concerns a Telegram conversation reaches the owner on Telegram, never on Slack."""
    return str(_on(where, app).dm_owner())


def open_dm(uid: str) -> str:
    """A person's private channel with the bot, in their app (Telegram: only once they have started the bot); raises
    when the app refuses."""
    return str(_on(uid).open_dm(uid))


def is_dm(channel: str) -> bool:
    """A private chat with one person (never a group)."""
    return bool(_on(channel).is_dm(channel))


def channels() -> list[Channel]:
    """[{id, name, member, app}] channels/groups the hub may offer (member: the bot can post there), every app's,
    cached; app says which, so the hub never guesses it from the id."""
    return [
        Channel(id=c['id'], name=c['name'], member=c['member'], app=app)
        for app, t in _transports.items()
        for c in t.channels()
    ]


def forget_channels() -> None:
    """Drop the cached channels() of every app, so the next call reads them again."""
    for t in _transports.values():
        t.forget_channels()


def channel_name(channel: str) -> str:
    """A channel's name; '' for private chats or when unknown."""
    return str(_on(channel).channel_name(channel))


def channel_ref(channel: str) -> str:
    """A channel as it reads in a message: Slack a clickable `<#C123>`; elsewhere '#name' (or the id)."""
    t = _on(channel)
    ref = getattr(t, 'channel_ref', None)
    return str(ref(channel)) if ref else '#' + (t.channel_name(channel) or str(channel))


def via(channel: str) -> str:
    """Where a conversation is, as a case or a task's audit reads it: 'in a DM', 'in #name', 'in a channel', or the
    transport's own words (optional `via`, '' for the default: WhatsApp names a person's 1:1 chat with the owner)."""
    t = _on(channel)
    own = getattr(t, 'via', None)
    said = str(own(channel)) if own else ''
    if said:
        return said
    if t.is_dm(channel):
        return 'in a DM'
    chan = t.channel_name(channel)
    return f'in #{chan}' if chan else 'in a channel'


def bot_in(channel: str) -> bool:
    """Can the bot read and post in this channel/group?"""
    return bool(_on(channel).bot_in(channel))


def link(channel: str, ts: str) -> str:
    """A URL that opens this message (or thread), built without a network call; '' when there is none."""
    return str(_on(channel).link(channel, ts))


def permalink(channel: str, ts: str) -> str:
    """A URL that opens this message, asked of the app where it has to be ('' when there is none)."""
    return str(_on(channel).permalink(channel, ts))


def thread_for(channel: str, ts: str, title: str) -> str:
    """The thread for a task started by the top-level message `ts` (Slack: ts itself; Telegram private chat: a new topic
    named `title`, returned as its message_thread_id; Telegram group: ts, the root of a reply chain)."""
    return str(_on(channel).thread_for(channel, ts, title))


def start_thread(
    channel: str,
    title: str,
    text: str,
    *,
    md: str | None = None,
    note: str | None = None,
    buttons: list[Button] | None = None,
) -> tuple[str | None, str | None]:
    """Start a conversation the bot opens itself (case threads, hub asks, drafts in the owner's DM): posts a head message
    and returns (thread, ts), (None, None) when refused. Slack: a top-level message, thread = its ts. Telegram private
    chat: a new topic named `title` holding the message."""
    if _paused(channel):
        return None, None
    return _sent(_on(channel), _on(channel).start_thread(channel, title, text, md=md, note=note, buttons=buttons))


# --- messages -----------------------------------------------------------------------------------------------------

_last = threading.local()  # the transport this thread of work last sent through (None: refused here), for last_error()


def _sent[R](t: ModuleType, result: R) -> R:
    _last.t = t
    return result


def _paused(where: str) -> bool:
    """Is this conversation's app paused? Then the send is refused here, and last_error() says 'paused'."""
    if app_of(where) not in PAUSED:
        return False
    _last.t = None
    return True


def post(
    channel: str,
    thread: str | None,
    text: str,
    *,
    md: str | None = None,
    note: str | None = None,
    buttons: list[Button] | None = None,
    broadcast: bool = False,
    note_below: bool = False,
    previews: bool = False,
) -> str | None:
    """Send a message to `channel`, in its own app; returns its ts or None (why: last_error()). Without md or note the
    message shows `text`, which may then hold mention() markup (routing's refusal). broadcast: a thread reply also shown
    in the channel. note_below: the note under the buttons instead of above them (Slack; ignored elsewhere). previews:
    let the app show previews of media links (Slack: unfurl_media); text links never unfurl."""
    if _paused(channel):
        return None
    t = _on(channel)
    return _sent(
        t,
        t.post(
            channel,
            thread,
            text,
            md=md,
            note=note,
            buttons=buttons,
            broadcast=broadcast,
            note_below=note_below,
            previews=previews,
        ),
    )


def last_error() -> str:
    """Why the last send on this thread of work failed ('' when unknown): the app's own reason where it gives one."""
    t = getattr(_last, 't', _t)
    return 'paused' if t is None else str(t.last_error())


class RefusedError(RuntimeError):
    """The app refused a send; the message is its own reason (last_error()), else what was refused."""


def must[R](result: R | None, what: str) -> R:
    """A send's result (post, update, start_thread...), or RefusedError when it failed: for callers that can't go on
    without it. what: the thing sent ('the card'), named in the error when the app gave no reason."""
    if not result:
        raise RefusedError(last_error() or f'{APP} refused {what}')
    return result


def gone(channel: str, why: str) -> bool:
    """Does `why` (a refusal's text) say the message in `channel` no longer exists, or can't be changed any more?"""
    return any(marker in why for marker in _on(channel).GONE)


def update(
    channel: str,
    ts: str,
    text: str,
    *,
    md: str | None = None,
    note: str | None = None,
    buttons: list[Button] | None = None,
) -> bool:
    """Replace a message the bot sent (buttons=None removes its buttons); False when refused."""
    if _paused(channel):
        return False
    t = _on(channel)
    return bool(_sent(t, t.update(channel, ts, text, md=md, note=note, buttons=buttons)))


def end_line(channel: str, ts: str, text: str, note: str, waiting: bool) -> None:
    """A turn's thinking line closes with its last word (update); a transport may say it its own way (optional
    `end_line`: WhatsApp's status message in a person's chat). waiting: the turn ended waiting for the owner."""
    if _paused(channel):
        return
    t = _on(channel)
    own = getattr(t, 'end_line', None)
    if own:
        own(channel, ts, text, note, waiting)
    else:
        update(channel, ts, text, note=note)


def note_only(channel: str, thread: str | None, line: str) -> str | None:
    """Post one small grey line; returns its ts or None."""
    if _paused(channel):
        return None
    t = _on(channel)
    return _sent(t, t.note_only(channel, thread, line))


def react(channel: str, ts: str, emoji: str, remove: bool = False) -> None:
    """Add or remove a reaction (Slack shortcode name, e.g. 'eyes'); never raises."""
    if not _paused(channel):
        _on(channel).react(channel, ts, emoji, remove=remove)


def delete(channel: str, ts: str) -> bool:
    """Delete one of the bot's own messages (paced to the app's limits); False when the app refuses."""
    return not _paused(channel) and bool(_on(channel).delete(channel, ts))


def upload(
    channel: str, thread: str | None, paths: Iterable[str], comment: str | None = None, *, find: bool = False
) -> str | None:
    """Send files (images inline where the app can) with an optional Markdown comment. Returns the ts of the message
    that carries them where the app gives it at once; find: wait for it where the app takes a while (Slack: a video at
    top level, up to a minute). None when it isn't known (find_upload() looks again). Raises when refused."""
    if _paused(channel):
        raise RefusedError('paused')
    t = _on(channel)
    return _sent(t, t.upload(channel, thread, list(paths), comment=comment, find=find))


def update_caption(channel: str, ts: str, md: str) -> None:
    """Replace the comment (caption) of a message that carries uploaded files, keeping the files. Raises when the app
    refuses."""
    if _paused(channel):
        raise RefusedError('paused')
    _on(channel).update_caption(channel, ts, md)


def find_upload(channel: str, since: str | float) -> str | None:
    """The ts of the bot's newest message with files sent after `since` (a ts, or an epoch time), or None; one look."""
    found: str | None = _on(channel).find_upload(channel, since)
    return found


def _file_app(file: Json) -> str:
    """The app a message's file came from: WhatsApp's carry a wa_id, Telegram's a file_id, Slack's a private URL."""
    if file.get('wa_id'):
        return 'whatsapp'
    return 'telegram' if file.get('file_id') else 'slack'


def fetch(file: Json, folder: str) -> tuple[str, str]:
    """(path here, '') of one file of a message (a Message's or ThreadMessage's 'files' entry) saved under
    FILES/<folder>, else ('', why not)."""
    got: tuple[str, str] = _on(app=_file_app(file)).fetch(file, folder)
    return got


def download(files: Iterable[Json] | None, folder: str) -> list[str]:
    """Save a message's files under FILES/<folder>; returns the paths as the agent sees them."""
    files = list(files or [])
    if not files:
        return []
    return list(_on(app=_file_app(files[0])).download(files, folder))  # one message's files: one app's


def replies(channel: str, thread: str) -> list[ThreadMessage] | None:
    """Every message of the thread (its root first), the bot's own too; None when it can't be read."""
    got: list[ThreadMessage] | None = _on(channel).replies(channel, thread)
    return got


def keep(channel: str, thread: str) -> None:
    """Keep what replies(channel, thread) returns from being forgotten (a transport with a capped log pins it)."""
    pin = getattr(_on(channel), 'keep', None)
    if pin:
        pin(channel, thread)


def sent_at(msg: ThreadMessage) -> float:
    """When the message was sent (epoch seconds): a Slack ts is that already; elsewhere the transport knows."""
    when = getattr(_on(msg['user'] or None), 'sent_at', None)
    return float(when(msg)) if when else float(msg['ts'])


def thread_messages(channel: str, thread: str, trigger_ts: str, since: str | None = None) -> list[ThreadMessage]:
    """The thread so far (or, for a new top-level message, the few just before it), oldest first. since: a ts; where
    the app can fetch from there (Slack), only messages from it on, so a long thread's newest replies aren't cut off."""
    got: list[ThreadMessage] = _on(channel).thread_messages(channel, thread, trigger_ts, since=since)
    return got


def transcript(msgs: Iterable[ThreadMessage], folder: str | None = None) -> tuple[list[str], list[str]]:
    """Messages (one conversation's) -> (['[Oct 28 12:30] Name: text' lines], downloaded file paths), skipping the
    bot's own; read by the app the people in it are in."""
    msgs = list(msgs)
    who = next((m['user'] for m in msgs if m['user']), None)
    got: tuple[list[str], list[str]] = _on(who).transcript(msgs, folder)
    return got


def lead_up(msgs: Iterable[ThreadMessage], user: str, before: str) -> list[ThreadMessage]:
    """`user`'s own untagged messages just before `before`, with no one else's between: an ask written in parts with
    the tag last ("readme is too long, compare them", then "@leafy")."""
    run: list[ThreadMessage] = []
    for m in sorted((m for m in msgs if float(m['ts']) < float(before)), key=lambda m: float(m['ts']), reverse=True):
        if m['user'] != user or m['bot'] or m['notice'] or m['deleted'] or m['mentioned']:
            break
        run.insert(0, m)
    return run


def ask(text: str | None, where: str | None = None) -> str:
    """The person's words, readable: without the mention that addressed the companion (its bot, or its owner's tag);
    `where` (the conversation, else the home app) says whose markup it is."""
    return str(_on(where).ask(text))


def readable(text: str | None, where: str | None = None) -> str:
    """App markup -> plain text for people and the agent, mentions as @Name; `where` as for ask()."""
    return str(_on(where).readable(text))
