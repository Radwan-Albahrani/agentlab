"""The Slack transport behind bot/chat.py: clients (bot, and the owner's read-only user token), Socket Mode events,
message layout and transcripts for the agent. Slack-only code (requests.py, errands.py, slack_mirror.py) also uses the
Slack helpers here directly (chat.slack_module())."""

import contextlib
import copy
import os
import re
import threading
import time
import urllib.request
from collections.abc import Callable, Iterable
from typing import Any, TypedDict

from slack_bolt import Ack, App
from slack_bolt.adapter.socket_mode import SocketModeHandler
from slack_sdk import WebClient
from slack_sdk.errors import SlackApiError
from slack_sdk.web import SlackResponse

from tables import Channel

from . import jobs
from .config import AGENT_FILES, DM_LINES, FILES, RECENT, RECENT_DM, log, owner_in, secret
from .shapes import Action, Button, Json, Message, ThreadMessage  # Json: a Slack API record from outside
from .text import to_slack, without_mention
from .when import say

APP = 'Slack'
HISTORY = True
KNOWS_DELETIONS = True  # a deleted message stays in a thread as a tombstone, or is gone from conversations.replies
PUBLIC_BOT = False  # only the workspace's people can write to it
TOPICS = False  # a DM thread without a task is left alone
GONE = ('message_not_found', 'cant_update_message', 'edit_window_closed')  # Slack's errors meaning it can't be changed
IGNORED = ('message_changed', 'message_deleted', 'bot_message', 'channel_join')  # not anyone's new words
WORDS = (None, 'thread_broadcast', 'file_share', 'bot_message', 'tombstone')  # subtypes that are someone's message
VIDEOS = ('.mp4', '.mov', '.webm')
UPLOAD_TIMEOUT = 300  # seconds per upload call when a video is attached
SHARE_TRIES, SHARE_EVERY = 30, 2  # files.info polls for a video post's message, ~60 s: Slack processes videos first


class _People(TypedDict):
    at: float
    list: list[Json]
    by_id: dict[str, Json]


class _Channels(TypedDict):
    at: float
    list: list[Channel]


app = App(token=secret('bot-token.txt'), token_verification_enabled=False)  # connect() checks it
_watchers: list[Callable[[str, str], None]] = []
_actions: list[tuple[str | re.Pattern[str], Callable[[Action], None]]] = []  # what on_action registered, in order
_handler: list[SocketModeHandler] = []  # the Socket Mode handler, once serve() runs
_seen: list[str] = []  # message ts already handed on (a mention arrives as both app_mention and message)
_failed = threading.local()  # why the last post on this thread failed, for last_error()
_me: list[SlackResponse] = []  # the bot token's auth.test, from connect()


def on_change(fn: Callable[[str, str], None]) -> Callable[[str, str], None]:
    """fn(channel, ts) after the companion posts, edits or uploads anything (ts: the message, or its thread), and for
    every message event Slack sends (ts: its thread, else the message)."""
    _watchers.append(fn)
    return fn


def _changed(channel: str, ts: str | None) -> None:
    for fn in _watchers:
        try:
            fn(channel, ts or '')
        except Exception as e:
            log('change watcher failed:', e)


USER: WebClient | None
try:
    USER = WebClient(token=secret('user-token.txt'))  # read-only, as the owner
except Exception:
    USER = None
ACTS_AS_OWNER = USER is not None  # the owner's user token: errands, team mode, tags on others' messages
WORKSPACE = ''  # https://<workspace>.slack.com/, set by connect()
_people: _People = {'at': 0.0, 'list': [], 'by_id': {}}  # cached workspace directory
_others: dict[str, Json] = {}  # id -> users_info record for people missing from _people
_bot: list[str] = []
MANIFEST = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'slack-manifest.yml')


def owner_client() -> WebClient:
    """USER, or an error when there is no user token (callers catch it)."""
    if USER is None:
        raise RuntimeError('no user token')
    return USER


def wanted_scopes(kind: str, path: str = MANIFEST) -> list[str]:
    """The manifest's `bot` or `user` scopes."""
    out: list[str] = []
    inside = False
    with open(path) as f:
        for line in f:
            if re.match(rf'^ {{4}}{kind}:\s*$', line):
                inside = True
            elif inside and (m := re.match(r'^\s+- (\S+)', line)):
                out.append(m.group(1))
            elif inside and line.strip() and not line.lstrip().startswith('#'):
                break
    return out


def missing_scopes(response: object, kind: str) -> list[str]:
    """Scopes the manifest asks for that this token (auth.test response) wasn't granted; [] when unknown."""
    granted = (getattr(response, 'headers', None) or {}).get('x-oauth-scopes')
    if granted is None:
        return []
    try:
        wanted = wanted_scopes(kind)
    except OSError:
        return []
    have = set(granted.split(','))
    return [s for s in wanted if s not in have]


def _refresh_people() -> None:
    found: list[Json] | None = []
    cursor: str | None = None
    try:
        while True:
            res = app.client.users_list(limit=500, cursor=cursor)
            found += res['members']
            cursor = (res.get('response_metadata') or {}).get('next_cursor')
            if not cursor:
                break
    except Exception as e:
        log('people list unavailable:', str(e)[:80])
        found = None
    _people['at'] = time.time()
    if found is not None:
        _people['by_id'] = {u['id']: u for u in found}
        _people['list'] = [u for u in found if not u.get('deleted') and not u.get('is_bot')]


def people() -> list[Json]:
    """The workspace's active people (no bots), cached ten minutes."""
    if time.time() - _people['at'] > 600:
        _refresh_people()
    return _people['list']


def colleagues() -> list[dict[str, str]]:
    """[{id, name, avatar}] of full members, sorted by name."""
    owner = owner_in('slack')
    out = [
        {'id': u['id'], 'name': member_name(u), 'avatar': u.get('profile', {}).get('image_48') or ''}
        for u in people()
        if u['id'] != owner and not (u.get('is_restricted') or u.get('is_ultra_restricted') or u['id'] == 'USLACKBOT')
    ]
    return sorted(out, key=lambda p: p['name'].casefold())


def _member(uid: str) -> Json:
    people()
    m = _people['by_id'].get(uid)
    if m is None:
        if uid not in _others:
            try:
                _others[uid] = app.client.users_info(user=uid)['user']
            except Exception:
                return {'id': uid}  # not kept: the next call asks again
        m = _others[uid]
    return m


def member_name(u: Json) -> str:
    return u.get('profile', {}).get('display_name') or u.get('real_name') or u.get('name') or u['id']


def name(uid: str) -> str:
    return member_name(_member(uid))


def avatar(uid: str) -> str:
    """48 px profile picture URL, or ''."""
    return _member(uid).get('profile', {}).get('image_48') or ''


def find_user(text: str) -> tuple[str | None, str]:
    """(user id, '') for a name, @mention or id; (None, why) when no one or several match."""
    text = text.strip()
    m = re.fullmatch(r'<?@?([UW][A-Z0-9]{6,})>?', text)
    if m:
        return m.group(1), ''
    if text in _people['by_id']:
        return text, ''
    want = text.strip().lstrip('@').casefold()

    def names(u: Json) -> set[str]:
        p = u.get('profile', {})
        return {
            x.casefold() for x in (u.get('name'), u.get('real_name'), p.get('display_name'), p.get('real_name')) if x
        }

    everyone = people()
    hits = [u for u in everyone if want in names(u)] or [
        u for u in everyone if want and any(want in n for n in names(u))
    ]
    if len(hits) == 1:
        return hits[0]['id'], ''
    if not hits:
        return None, f'Nobody in Slack is called "{text}".'
    return (
        None,
        f'"{text}" matches {len(hits)} people ({", ".join(name(u["id"]) for u in hits[:5])}); be more specific.',
    )


BROADCASTS = {'here', 'channel', 'everyone'}
# code, Slack's own <…> tokens (mentions, links) and bare URLs: never tagged
_UNTOUCHED = re.compile(r'```.*?(?:```|$)|`[^`\n]*`|<[^>\n]*>|https?://\S+', re.S)
_tags: dict[str, Any] = {'from': None, 'ids': {}, 'pattern': None}  # built from one _people['list']


def _name_index() -> tuple[dict[str, set[str]], re.Pattern[str] | None]:
    """casefolded name -> ids (real, display and unique first names) and the pattern finding them, longest first."""
    everyone = people()
    if _tags['from'] is not everyone:
        ids: dict[str, set[str]] = {}
        firsts: dict[str, set[str]] = {}
        for u in everyone:
            p = u.get('profile', {})
            for n in (u.get('real_name'), p.get('real_name'), p.get('display_name')):
                if n and n.strip():
                    ids.setdefault(' '.join(n.split()).casefold(), set()).add(u['id'])
            real = (u.get('real_name') or p.get('real_name') or '').split()
            if len(real) > 1:
                firsts.setdefault(real[0].casefold(), set()).add(u['id'])
        for first, who in firsts.items():
            ids.setdefault(first, set()).update(who)
        for word in BROADCASTS:
            ids.pop(word, None)
        alts = '|'.join(re.escape(n) for n in sorted(ids, key=len, reverse=True))
        pattern = re.compile(rf'(?<![\w@/.+\-])@({alts})(?!\w)', re.I) if alts else None
        _tags.update({'from': everyone, 'ids': ids, 'pattern': pattern})
    return _tags['ids'], _tags['pattern']


def tag_names(text: str) -> str:
    """'@Reem AlWesmi' -> '<@U…>' for a name one workspace member has; code, links, emails and ambiguous names stay."""
    if '@' not in text:
        return text
    ids, pattern = _name_index()
    if pattern is None:
        return text

    def tag(m: re.Match[str]) -> str:
        who = ids.get(' '.join(m.group(1).split()).casefold(), set())
        return f'<@{next(iter(who))}>' if len(who) == 1 else m.group(0)

    out, at = [], 0
    for kept in _UNTOUCHED.finditer(text):
        out += [pattern.sub(tag, text[at : kept.start()]), kept.group(0)]
        at = kept.end()
    return ''.join([*out, pattern.sub(tag, text[at:])])


def ask(text: str | None) -> str:
    """The person's words, readable: without the @-mention that addressed the companion (its bot, or its owner's tag)."""
    return readable(without_mention(text, {bot_user(), owner_in('slack')}))


def bot_user() -> str:
    if not _bot:
        _bot.append(app.client.auth_test()['user_id'])
    return _bot[0]


def dm_owner() -> str:
    return open_dm(owner_in('slack'))


def open_dm(uid: str) -> str:
    return str(app.client.conversations_open(users=uid)['channel']['id'])


def is_dm(channel: str) -> bool:
    return (channel or '').startswith('D')


def mention(uid: str) -> str:
    return f'<@{uid}>'


def channel_ref(channel: str) -> str:
    """A clickable channel link in a message."""
    return f'<#{channel}>'


def thread_for(channel: str, ts: str, title: str) -> str:
    """A top-level message is its own thread."""
    return ts


def channel_name(channel: str) -> str:
    """A channel id's name; '' for DMs or without the read scopes."""
    if channel[:1] not in ('C', 'G'):
        return ''
    try:
        return app.client.conversations_info(channel=channel)['channel'].get('name', '')
    except Exception as e:
        log('channel name unavailable:', str(e)[:80])
        return ''


_channels: _Channels = {'at': 0.0, 'list': []}


def channels() -> list[Channel]:
    """[{id, name, member}] of public channels and private ones the bot is in (member: bot can post), cached."""
    if time.time() - _channels['at'] > 300:
        found: list[Channel] = []
        cursor: str | None = None
        try:
            while True:
                res = app.client.conversations_list(
                    types='public_channel,private_channel', exclude_archived=True, limit=1000, cursor=cursor
                )
                found += [
                    {'id': c['id'], 'name': c['name'], 'member': bool(c.get('is_member'))} for c in res['channels']
                ]
                cursor = (res.get('response_metadata') or {}).get('next_cursor')
                if not cursor:
                    break
            _channels['list'] = sorted(found, key=lambda c: c['name'])
        except Exception as e:
            log('channel list unavailable:', str(e)[:80])
        _channels['at'] = time.time()
    return _channels['list']


def forget_channels() -> None:
    _channels['at'] = 0.0


def bot_in(channel: str) -> bool:
    try:
        return bool(app.client.conversations_info(channel=channel)['channel'].get('is_member'))
    except Exception:
        return False


def permalink(channel: str, ts: str, client: WebClient | None = None) -> str:
    try:
        return (client or app.client).chat_getPermalink(channel=channel, message_ts=ts)['permalink']
    except Exception:
        return ''


def link(channel: str, ts: str) -> str:
    """A message link built without an API call."""
    return f'{WORKSPACE}archives/{channel}/p{ts.replace(".", "")}' if WORKSPACE and channel and ts else ''


def readable(text: str | None) -> str:
    """Slack markup -> plain text: <@U1> -> @name, <url|label> -> label (url)."""
    text = re.sub(r'<@([A-Z0-9]+)>', lambda m: '@' + name(m.group(1)), text or '')
    text = re.sub(r'<#[A-Z0-9]+\|([^>]+)>', r'#\1', text)
    text = re.sub(r'<(https?://[^|>]+)\|([^>]+)>', r'\2 (\1)', text)
    text = re.sub(r'<(https?://[^>]+)>', r'\1', text)
    return text.replace('&amp;', '&').replace('&lt;', '<').replace('&gt;', '>')


def _mrkdwn(text: str) -> str:
    """Markdown links -> Slack's <url|label>, for mrkdwn text (a note's context line, notification text)."""
    return re.sub(r'\[([^\]]+)\]\((https?://[^)\s]+)\)', r'<\2|\1>', text)


def blocks(md: str | None = None, note: str | None = None, legacy: bool = False) -> list[Json] | None:
    """Block Kit: `md` as a markdown block (mrkdwn sections if `legacy`), `note` as a grey context line."""
    b: list[Json] = []
    md, note = md and tag_names(md), note and tag_names(note)
    if md:
        if legacy:
            t = to_slack(md, 11000)
            b += [
                {'type': 'section', 'text': {'type': 'mrkdwn', 'text': t[i : i + 2900]}} for i in range(0, len(t), 2900)
            ]
        else:
            b.append({'type': 'markdown', 'text': md[:11500]})
    if note:
        b.append({'type': 'context', 'elements': [{'type': 'mrkdwn', 'text': _mrkdwn(note)[:2900]}]})
    return b or None


def buttons(*items: Button) -> Json:
    """An actions block: items are (action_id, label, value, style or None)."""
    return {
        'type': 'actions',
        'elements': [
            {
                'type': 'button',
                'action_id': a,
                'value': v,
                'text': {'type': 'plain_text', 'text': label[:75]},
                **({'style': style} if style else {}),
            }
            for a, label, v, style in items
        ],
    }


def _send(
    call: Callable[..., SlackResponse],
    md: str | None,
    note: str | None,
    items: list[Button] | None = None,
    note_below: bool = False,
    **kw: Any,
) -> SlackResponse | None:
    """The message as blocks: md, then the note and buttons (buttons first if note_below); mrkdwn sections when Slack
    refuses the markdown block. None when Slack refuses it (why: last_error())."""
    _failed.why = ''
    for legacy in (False, True):
        try:
            body, foot = blocks(md, None, legacy) or [], blocks(None, note, legacy) or []
            acts = [buttons(*items)] if items else []
            b = [*body, *acts, *foot] if note_below else [*body, *foot, *acts]
            return call(blocks=b or None, **kw | {'text': tag_names(kw['text'])})
        except Exception as e:
            if legacy or 'invalid_blocks' not in str(e):
                log(f'{call.__name__} failed:', e)
                _failed.why = str(e)
                break
    return None


def last_error() -> str:
    """Slack's own reason the last post() on this thread failed ('' if it didn't)."""
    return str(getattr(_failed, 'why', ''))


def post(
    channel: str,
    thread_ts: str | None,
    text: str,
    *,
    md: str | None = None,
    note: str | None = None,
    buttons: list[Button] | None = None,
    broadcast: bool = False,
    note_below: bool = False,
    previews: bool = False,
) -> str | None:
    """text: notification/fallback text; md and note: what the message shows; broadcast: a thread reply also shown in
    the conversation (and notifying there); note_below: the note under the buttons; previews: media links unfurl."""
    r = _send(
        app.client.chat_postMessage,
        md,
        note,
        buttons,
        note_below,
        channel=channel,
        thread_ts=thread_ts,
        text=text[:3000],
        unfurl_links=False,
        **({} if previews else {'unfurl_media': False}),
        **({'reply_broadcast': True} if broadcast and thread_ts else {}),
    )
    if r:
        _changed(channel, thread_ts or r['ts'])
    return str(r['ts']) if r else None


def start_thread(
    channel: str,
    title: str,
    text: str,
    *,
    md: str | None = None,
    note: str | None = None,
    buttons: list[Button] | None = None,
) -> tuple[str | None, str | None]:
    """A top-level message; its ts is the thread."""
    ts = post(channel, None, text, md=md, note=note, buttons=buttons)
    return ts, ts


def update(
    channel: str,
    ts: str,
    text: str,
    *,
    md: str | None = None,
    note: str | None = None,
    buttons: list[Button] | None = None,
) -> bool:
    if _send(app.client.chat_update, md, note, buttons, channel=channel, ts=ts, text=text[:3000]) is None:
        return False
    _changed(channel, ts)
    return True


def update_caption(channel: str, ts: str, md: str) -> None:
    """Replace the comment of a message that carries uploaded files (raises when Slack refuses)."""
    app.client.chat_update(channel=channel, ts=ts, text=to_slack(tag_names(md), 3900))
    _changed(channel, ts)


def note_only(channel: str, thread_ts: str | None, line: str) -> str | None:
    """Post one small grey line."""
    return post(channel, thread_ts, _mrkdwn(re.sub(r':[a-z_]+:\s*', '', line)), note=line)


def react(channel: str, ts: str, emoji: str, remove: bool = False) -> None:
    with contextlib.suppress(Exception):
        (app.client.reactions_remove if remove else app.client.reactions_add)(channel=channel, timestamp=ts, name=emoji)


def delete(channel: str, ts: str) -> bool:
    """Delete one of the bot's own messages, waiting out Slack's rate limit (chat.delete allows ~50 a minute); False
    when Slack refuses it (gone already counts as deleted)."""
    for _ in range(10):
        try:
            app.client.chat_delete(channel=channel, ts=ts)
            return True
        except SlackApiError as e:
            if e.response.get('error') == 'message_not_found':
                return True
            if e.response.get('error') != 'ratelimited':
                log('not deleted:', channel, ts, e.response.get('error'))
                return False
            time.sleep(float(e.response.headers.get('Retry-After', 3)))
    return False


def _uploader() -> WebClient:
    """The bot client with a long timeout, for uploads that carry a video."""
    c = copy.copy(app.client)
    c.timeout = UPLOAD_TIMEOUT
    return c


def upload(
    channel: str, thread_ts: str | None, paths: Iterable[str], comment: str | None = None, *, find: bool = False
) -> str | None:
    """Upload files with a Markdown comment. find: the ts of the message they became, top level only: a video's from
    files.info once Slack has processed it (~60 s at most); otherwise None (find_upload() scans the history). Raises
    when Slack refuses."""
    paths = list(paths)
    video = any(p.lower().endswith(VIDEOS) for p in paths)
    r = (_uploader() if video else app.client).files_upload_v2(
        channel=channel,
        thread_ts=thread_ts,
        initial_comment=to_slack(tag_names(comment), 3900) if comment else None,
        file_uploads=[{'file': p, 'filename': os.path.basename(p)} for p in paths],
    )
    _changed(channel, thread_ts)
    if not find or thread_ts or not video:
        return None
    ids = [f['id'] for f in ((r.get('files') if r else None) or []) if f.get('id')]
    return _shared_ts(channel, ids)


def _shared_ts(channel: str, file_ids: list[str]) -> str | None:
    """The ts of the message an upload became, from files.info `shares`, filled in once Slack has the file ready."""
    for i in range(SHARE_TRIES if file_ids else 0):
        for fid in file_ids:
            try:
                shares = app.client.files_info(file=fid)['file'].get('shares') or {}
            except Exception as e:
                log('files.info failed:', fid, e)
                continue
            for kind in ('public', 'private'):
                for s in (shares.get(kind) or {}).get(channel) or []:
                    if s.get('ts'):
                        return str(s['ts'])
        if i < SHARE_TRIES - 1:
            time.sleep(SHARE_EVERY)
    return None


def landed(channel: str, upload: SlackResponse | Json | None, tries: int = 4) -> str:
    """The ts of the message an upload made in `channel`, or '' when Slack doesn't say in time (it shares
    asynchronously)."""
    ids = [f['id'] for f in (upload or {}).get('files') or [] if f.get('id')]
    for n in range(tries if ids else 0):
        try:
            shares = app.client.files_info(file=ids[0])['file'].get('shares') or {}
        except Exception as e:
            log('upload not found:', str(e)[:120])
            return ''
        for kind in ('private', 'public'):
            found = (shares.get(kind) or {}).get(channel)
            if found:
                return str(found[0]['ts'])
        time.sleep(0.5 * (n + 1))
    return ''


def find_upload(channel: str, since: str | float) -> str | None:
    """The ts of the bot's newest message with files after `since` (a ts, or an epoch time); uploads don't return it."""
    msgs = app.client.conversations_history(channel=channel, oldest=f'{float(since):.6f}', limit=50)['messages']
    return next((str(m['ts']) for m in msgs if m.get('files') and m.get('user') == bot_user()), None)


def thread_message(m: Json) -> ThreadMessage:
    """A Slack message (conversations.replies/history) -> the chat ThreadMessage, `native` the message itself."""
    user = m.get('user') or ''
    raw = m.get('text') or ''
    me = bool(user) and user == bot_user()
    who = (m.get('bot_profile') or {}).get('name') or (name(user) if user else '') or m.get('username') or 'An app'
    return {
        'ts': str(m.get('ts') or ''),
        'user': user,
        'name': who,
        'text': ask(raw).strip(),
        'raw_text': raw,
        'files': m.get('files') or [],
        'bot': bool(m.get('bot_id')) or me,
        'me': me,
        'mentioned': f'<@{bot_user()}>' in raw,
        'edited': bool(m.get('edited')),
        'deleted': m.get('subtype') == 'tombstone',
        'notice': m.get('subtype') not in WORDS,
        'native': m,
    }


def replies(channel: str, ts: str) -> list[ThreadMessage] | None:
    """Every message of the thread at `ts` (its root first), read by the bot or else as the owner; None when neither
    can read it."""
    for client in (app.client, USER):
        if client is None:
            continue
        try:
            out: list[Json] = []
            cursor = None
            while True:
                r = client.conversations_replies(channel=channel, ts=ts, limit=200, cursor=cursor)
                out += r['messages']
                cursor = (r.get('response_metadata') or {}).get('next_cursor')
                if not r.get('has_more') or not cursor:
                    return [thread_message(m) for m in out]
        except Exception as e:
            log('thread unreadable:', channel, ts, str(e)[:120])
    return None


def fetch(f: Json, folder: str) -> tuple[str, str]:
    """(path here, '') of one Slack file downloaded into <folder>, else ('', why not)."""
    url = f.get('url_private_download') or f.get('url_private')
    if not url:
        return '', 'Slack gave no link to it'
    fname = re.sub(r'[^\w.\-]+', '_', f.get('name') or f.get('id', 'file'))[:80]
    path = os.path.join(FILES, folder, fname)
    try:
        os.makedirs(os.path.join(FILES, folder), exist_ok=True)
        req = urllib.request.Request(url, headers={'Authorization': f'Bearer {app.client.token}'})
        with urllib.request.urlopen(req, timeout=60) as r, open(path, 'wb') as w:
            w.write(r.read())
        os.chmod(path, 0o644)
    except Exception as e:
        log('file download failed:', fname, e)
        return '', f"couldn't download it: {str(e)[:100]}"
    return path, ''


def download(files: Iterable[Json] | None, folder: str) -> list[str]:
    """Download Slack files into <folder>; returns the paths as the agent sees them."""
    got = (fetch(f, folder)[0] for f in files or [])
    return [f'{AGENT_FILES}/{folder}/{os.path.basename(p)}' for p in got if p]


def _raw(t: ThreadMessage) -> Json:
    """The Slack message behind a ThreadMessage (its fields, when it came without one)."""
    if t['native'] is not None:
        return t['native']
    return {'ts': t['ts'], 'user': t['user'], 'text': t['raw_text'], 'files': t['files']} | (
        {'bot_id': 'B', 'bot_profile': {'name': t['name']}} if t['bot'] else {}
    )


def transcript(msgs: Iterable[ThreadMessage], folder: str | None = None) -> tuple[list[str], list[str]]:
    """Messages -> ('[Oct 28 12:30] Name: text' lines, downloaded file paths), skipping the bot's own posts."""
    me = bot_user()
    lines: list[str] = []
    files: list[str] = []
    for t in msgs:
        m = _raw(t)
        if m.get('user') == me:
            continue
        who = (m.get('bot_profile') or {}).get('name') or name(m.get('user', '?'))
        if m.get('bot_id'):
            who += ' (app)'
        text = m.get('text') or ''
        for a in m.get('attachments') or []:
            text += '\n' + (a.get('text') or a.get('fallback') or '')
        when = say(float(m['ts']), 'stamp')
        lines.append(f'[{when}] {who}: {readable(text.strip())}')
        got = download(m.get('files'), folder) if folder else []
        if got:
            lines.append('    attached: ' + ', '.join(os.path.basename(g) for g in got))
        files += got
    return lines, files


def thread_messages(channel: str, thread_ts: str, trigger_ts: str, since: str | None = None) -> list[ThreadMessage]:
    """The whole thread, or for a new message the ones before it: in a channel the last minutes (older ones are other
    conversations), in a DM the last days, since "I fixed them" there usually answers what was said hours ago.
    since: only the replies from this ts on (so a thread past 200 messages still yields its newest)."""
    try:
        if thread_ts != trigger_ts or since:
            after: dict[str, Any] = {'oldest': since} if since else {}
            msgs = app.client.conversations_replies(channel=channel, ts=thread_ts, limit=200, **after)['messages']
            return [thread_message(m) for m in msgs]
        dm = channel.startswith('D')
        oldest = f'{float(trigger_ts) - (RECENT_DM if dm else RECENT):.6f}'
        msgs = app.client.conversations_history(
            channel=channel, latest=trigger_ts, oldest=oldest, inclusive=True, limit=DM_LINES if dm else 12
        )['messages']
        return [thread_message(m) for m in reversed(msgs)]
    except Exception as e:
        log('context failed:', e)
        return []


# --- connection and events ----------------------------------------------------------------------------------------


def connect() -> str:
    """Verify the bot token (auth.test); returns the workspace URL."""
    global WORKSPACE
    me = app.client.auth_test()
    _me[:] = [me]
    WORKSPACE = str(me['url'])
    return WORKSPACE


def workspace() -> str:
    return WORKSPACE


def check_setup() -> list[tuple[str, str]]:
    """The scopes the manifest asks for that a token lacks: without them messages go unseen."""
    tokens: list[tuple[str, object]] = [('bot', _me[0])] if _me else []
    if USER:
        try:
            tokens.append(('user', USER.auth_test()))
        except Exception as e:
            log('user token check failed:', e)
    out: list[tuple[str, str]] = []
    for kind, r in tokens:
        missing = missing_scopes(r, kind)
        if missing:
            log(f'Slack {kind} token is missing scopes:', ', '.join(missing))
            out.append(
                (
                    f'The Slack app is missing {kind} scopes: {", ".join(missing)}',
                    f'Add them under OAuth & Permissions ({kind} token scopes), then reinstall the app. Until then '
                    'some messages are never seen.',
                )
            )
    return out


def serve() -> None:
    """Socket Mode until the process ends."""
    _handler[:] = [SocketModeHandler(app, secret('app-token.txt'))]
    _handler[0].start()


def connected() -> bool:
    try:
        return bool(_handler and _handler[0].client.is_connected())
    except Exception:
        return False


def _once(ts: str) -> bool:
    if ts in _seen:
        return False
    _seen.append(ts)
    del _seen[:-500]
    return True


def noticed(ev: Json) -> None:
    """Any message event (new, edited, deleted; anyone's, the companion's too): on_change for its thread."""
    msg = ev.get('message') or ev.get('previous_message') or ev
    ts = msg.get('thread_ts') or (ev.get('deleted_ts') if msg is ev else None) or msg.get('ts')
    if ts:
        _changed(ev.get('channel', ''), ts)


def tagged_by_edit(ev: Json) -> Json | None:
    """An edit that adds the companion's tag to a message: the message as it is now, or None. Only the tag counts:
    other edits change nothing already asked."""
    if ev.get('subtype') != 'message_changed':
        return None
    new, old, tag = ev.get('message') or {}, ev.get('previous_message') or {}, f'<@{bot_user()}>'
    if new.get('bot_id') or tag not in (new.get('text') or '') or tag in (old.get('text') or ''):
        return None
    return dict(new, channel=ev['channel'], channel_type=ev.get('channel_type'))


def message(ev: Json, mentioned: bool) -> Message:
    """A Slack message event -> the chat Message."""
    ch = ev['channel']
    raw = ev.get('text') or ''
    return {
        'channel': ch,
        'ts': ev['ts'],
        'thread': ev.get('thread_ts'),
        'user': ev.get('user'),
        'text': ask(raw).strip(),
        'raw_text': raw,
        'files': ev.get('files') or [],
        'mentioned': bool(mentioned),
        'dm': is_dm(ch),
        'bot': bool(ev.get('bot_id')),
        'native': ev,
    }


def _incoming(handler: Callable[[Message], None], ev: Json, mentioned: bool) -> None:
    """Every message event: on_change first (edits, deletions and the companion's own posts included), then anyone's
    new words, once each, to the handler. An edit that adds the tag counts as a new tagged message."""
    noticed(ev)
    edited = tagged_by_edit(ev)
    if edited:
        log('tag added by an edit', ev['channel'], edited['ts'])
        ev, mentioned, once = edited, True, edited['ts'] + ':tagged'
    else:
        once = ev.get('ts') or ''
    if ev.get('bot_id') or ev.get('subtype') in IGNORED:
        return
    if _once(once):
        handler(message(ev, mentioned))


_handlers: list[Callable[[Message], None]] = []


def on_message(handler: Callable[[Message], None]) -> None:
    _handlers.append(handler)

    @app.event('app_mention')
    def _mention(event: Json) -> None:
        jobs.guarded('slack mention', _incoming, handler, event, True)

    @app.event('message')
    def _message(event: Json) -> None:
        jobs.guarded('slack message', _incoming, handler, event, f'<@{bot_user()}>' in (event.get('text') or ''))


def replay(channel: str) -> None:
    """Hand on a DM's messages since the companion's last reply, oldest first: ones it missed (it couldn't see them)."""
    missed: list[Json] = []
    for m in app.client.conversations_history(channel=channel, limit=20)['messages']:  # newest first
        if m.get('bot_id') or m.get('user') == bot_user():
            break
        missed.append(m)
    for m in reversed(missed):
        for handler in _handlers:
            _incoming(handler, dict(m, channel=channel, channel_type='im'), f'<@{bot_user()}>' in (m.get('text') or ''))
    log('replayed', channel, len(missed))


def action(body: Json) -> Action:
    """A block_actions payload -> the chat Action."""
    a, msg = body['actions'][0], body.get('message') or {}
    return {
        'action': a.get('action_id') or '',
        'value': a.get('value') or '',
        'user': body['user']['id'],
        'channel': (body.get('channel') or {}).get('id') or '',
        'ts': (body.get('container') or {}).get('message_ts') or msg.get('ts') or '',
        'thread': msg.get('thread_ts'),
    }


def on_action(matcher: str | re.Pattern[str], handler: Callable[[Action], None]) -> None:
    """A button: acknowledge the press, hand the handler an Action."""
    _actions.append((matcher, handler))

    @app.action(matcher)
    def _press(ack: Ack, body: Json) -> None:
        ack()
        jobs.guarded(f'slack action {matcher}', handler, action(body))


def poll_blocks(
    intro: str, rows: list[tuple[str, list[tuple[str, str]], str]], note: str, items: list[Button]
) -> list[Json]:
    """A poll as Block Kit: the intro, a section per option with a context row of its voters (up to 9 pictures, then
    the names: Slack's context rows hold at most 10 elements), the note, the vote buttons. rows: (option line,
    [(name, avatar URL)], names line)."""
    b = blocks(intro) or []
    for line, pics, names in rows:
        b += blocks(line) or []
        if names:
            shown = [{'type': 'image', 'image_url': url, 'alt_text': who} for who, url in pics if url][:9]
            b.append({'type': 'context', 'elements': [*shown, {'type': 'mrkdwn', 'text': names[:2900]}]})
    b += blocks(None, note) or []
    if items:
        b.append(buttons(*items))
    return b


def post_blocks(channel: str, text: str, blocks: list[Json]) -> str:
    """A message laid out by Slack-only code (a poll); its ts. Raises when Slack refuses."""
    return str(
        app.client.chat_postMessage(channel=channel, text=tag_names(text), blocks=blocks, unfurl_links=False)['ts']
    )


def update_blocks(channel: str, ts: str, text: str, blocks: list[Json]) -> None:
    """Replace a message laid out by Slack-only code. Raises when Slack refuses."""
    app.client.chat_update(channel=channel, ts=ts, text=tag_names(text), blocks=blocks)
