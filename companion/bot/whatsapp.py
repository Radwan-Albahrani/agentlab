"""WhatsApp transport (the contract is bot/chat.py): the owner's own account, linked as a device to GOWA (the
go-whatsapp-web-multidevice sidecar, on a network only the companion shares with it); GOWA's webhook in, its REST API
out.

The rule this module owns: the account is the owner's, so what it writes reads as theirs.
- Calls are the owner's own messages (is_from_me), and in a 1:1 chat with someone the owner gave access to (the
  `access` setting: the owner's "/leafy /allow" in that chat, or the hub), that person's messages; never theirs in a
  group. Either way only a message starting with the trigger word, or a WhatsApp reply to one of its own messages in
  that chat; anything else, the owner's notes in their self chat too, is not for it. Nobody else's message reaches routing, gets an answer or even a refusal (a refusal
  would be the owner's account writing to a stranger).
- It writes only in the owner's self chat ("Message yourself"), or in a chat where the owner called it within
  CALL_WINDOW: by starting a message with the trigger word (/leafy), or by quoting one of its messages; or in the 1:1
  chat of a person with access, within CALL_WINDOW of their last call and while they still have it. Never anywhere
  else, never to start a chat, never in bulk (paced, at most fmt.MESSAGES messages per answer). A call outside the
  self chat (a person's, or the owner's when its answer is slow) gets only 👀 and one status message edited in neutral
  words (_status_message) before its answer: no edits elsewhere.
  The owner's /allow or /deny in a 1:1 chat gets ✅ and one line there (they said it openly), for COMMAND_REPLY.
- _send is the only caller of GOWA's send and change routes, and asks _may_send first; _call refuses any route not in
  ENDPOINTS. Every message starts with the companion's name (fmt.signature), so people see who writes.
Ids: a chat is its JID; ts are minted here (WhatsApp's message ids are not numbers) and mapped to (chat, message id);
a thread is the ts of a reply chain's root. GOWA keeps its own store; what the companion took as a call and what it
sent are logged here, capped, under `wa:` in the companion store; nothing else is kept.
"""

import base64
import contextlib
import datetime
import hashlib
import hmac
import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections.abc import Callable, Iterable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from tables import Channel

from . import jobs
from . import whatsapp_format as fmt
from .config import (
    AGENT_FILES,
    COMP,
    DM_LINES,
    FILES,
    ID,
    NAME,
    RECENT,
    RECENT_DM,
    TOKEN_FILES,
    access_list,
    feature,
    give_access,
    has_access,
    learn_owner,
    log,
    secret,
)
from .shapes import Action, Button, Json, Message, ThreadMessage
from .text import EMOJI
from .when import say

APP = 'WhatsApp'
ACTS_AS_OWNER = False  # Slack's owner token (errands, team and dry-run modes): not this
HISTORY = False  # it keeps its own log of calls and answers
KNOWS_DELETIONS = False  # its log is capped: a message missing from it is only old
PUBLIC_BOT = False  # only the owner's own messages ever reach it
TOPICS = False
OWN_ACCOUNT = True  # it is the owner's account: see the module docstring
REPLIES_ONLY = True  # only the trigger word or a reply to its own message reaches it (_on_message)
TRIGGER = True  # the owner picks the word that calls it (config.FEATURES)
GONE = ('not found', 'too old')  # GOWA's errors meaning the message to change is gone or can't be changed any more

BASE = 'http://whatsapp:3000'  # GOWA, on the companion stack's private network
DEVICE = ID  # GOWA serves several devices: this companion's is named after it
PORT = 8791  # the webhook GOWA posts to (http://companion:8791/whatsapp)
CALL_WINDOW = 24 * 3600  # a call opens its chat for a day; each new call there renews it
# a person's status message: edited at most this often, and only while WhatsApp still lets it be edited (~15 min)
STATUS_GAP, STATUS_EDITABLE = 45, 14 * 60
DONE = 'Done.'
COMMAND_REPLY = 60  # the owner's /allow or /deny in a 1:1 chat opens it this long, for its answer there
STATUS_DELAY = 5  # the owner's call outside the self chat shows a status message only when its answer takes longer
STATUS_EVERY = 30  # seconds between reads of the link's state
RECONNECT = 60  # a bridge that just started has this long to restore a linked session before it counts as unlinked
LINK_FOR, LINK_POLL = 300, 2  # a hub ask to link shows its QR or code this long; checked this often
PER_CHAT_GAP, PER_MINUTE = 1.5, 20  # pacing: seconds between messages in one chat, messages a minute in all
TIMEOUT, MAX_BODY, MAX_FILE = 30, 1 << 20, 50 * 1024 * 1024
LOG_PER_CHAT, LOG_CHATS, LOG_TEXT, IDS_MAX = 500, 200, 4096, 5000
# a person (by number or hidden id) or a group: never status, broadcast lists or channels
CHATS = ('@s.whatsapp.net', '@lid', '@g.us')
UNLINKED = 'unlinked@s.whatsapp.net'  # the owner's chat before they linked: a chat _may_send never allows
HUB_LINE = 'Decide on the hub: its Approvals list has this.'  # what buttons become in the self chat
# Every GOWA route it uses; _call refuses any other (polls, scheduled sends, groups, read receipts, presence...).
ENDPOINTS = frozenset(
    {
        ('GET', '/app/status'),
        ('GET', '/app/login'),
        ('GET', '/app/login-with-code'),
        ('GET', '/devices'),
        ('POST', '/devices'),
        ('GET', '/user/my/groups'),
        ('GET', '/chat/{chat}/messages'),
        ('GET', '/message/{id}/download'),
        ('POST', '/send/message'),
        ('POST', '/send/image'),
        ('POST', '/send/video'),
        ('POST', '/send/file'),
        ('POST', '/message/{id}/update'),
        ('POST', '/message/{id}/revoke'),
        ('POST', '/message/{id}/reaction'),
    }
)

_KEYS: dict[str, str] = {}
_lock = threading.RLock()
_send_lock = threading.Lock()  # held from a send until its message id is recorded: its echo waits for it
# owner, owner_lid: the linked account; calls: {chat: when the owner last called it there}; guests: {1:1 chat: {who,
# at}}: when the person with access there last called it; last: the newest ts minted;
# hold: what WhatsApp did to the account {state: logged_out | locked | banned, code, reason, until}; timelock: {until}
# heard: the newest message time GOWA told it of (a replay starts there); names: {JID: the name WhatsApp showed};
# commands: {1:1 chat: when the owner last sent /allow or /deny there} (missing in state kept before it)
_meta: Json = {
    'owner': '',
    'owner_lid': '',
    'calls': {},
    'guests': {},
    'last': 0.0,
    'hold': {},
    'timelock': {},
    'names': {},
    'heard': 0.0,
    'commands': {},
}
# up_since: when the bridge started answering (again)
_status: Json = {'ok_at': 0.0, 'up_since': 0.0, 'connected': False, 'logged_in': False, 'error': ''}
_logs: dict[str, list[Json]] = {}  # chat -> [{ts, id, thread, user, name, me, text, at, files, mentioned, ...}]
_ts: dict[tuple[str, str], str] = {}  # (chat, message id) -> ts
_sent: list[str] = []  # message ids it sent (newest last): never a call
_seen: list[str] = []  # message ids already handed on: GOWA retries a webhook, a replay reads them again
_groups: Json = {'at': 0.0, 'names': {}}  # group JID -> subject, re-read hourly
_link: Json = {'gen': 0, 'until': 0.0}  # the hub's link ask under way
_due: dict[str, Json] = {}  # a thinking line's ts -> {chat, thread, done}: the owner's call's status, not sent yet
_handlers: list[Callable[[Message], None]] = []
_watchers: list[Callable[[str, str], None]] = []
_actions: list[tuple[str | re.Pattern[str], Callable[[Action], None]]] = []
_paced: dict[str, float] = {}
_minute: list[float] = []
_bad_signatures = [0]
_dirty: set[str] = set()
_gone: set[str] = set()
_flushed = [0.0]
_loaded = [False]
_stop = threading.Event()
_failed = threading.local()  # why the last send on this thread failed, for last_error()


class WhatsAppError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


# --- GOWA ---------------------------------------------------------------------------------------------------------


def _keys() -> dict[str, str]:
    """whatsapp-gowa.env, the file GOWA reads as its .env: APP_BASIC_AUTH (user:password), WHATSAPP_WEBHOOK_SECRET."""
    if not _KEYS:
        for line in secret(TOKEN_FILES['whatsapp']).splitlines():
            k, _, v = line.partition('=')
            _KEYS[k.strip()] = v.strip()
    return _KEYS


def _sleep(seconds: float) -> None:
    time.sleep(seconds)


def _http(method: str, path: str, data: bytes | None = None, ctype: str = '') -> tuple[int, bytes]:
    """One request to GOWA as the companion's device: (status, body). Raises OSError when GOWA doesn't answer."""
    auth = base64.b64encode(_keys().get('APP_BASIC_AUTH', '').encode()).decode()
    headers = {'Authorization': f'Basic {auth}', **({'Content-Type': ctype} if ctype else {})}
    if not path.startswith('/devices'):  # GOWA refuses any request naming a device it doesn't have yet (with a 500)
        headers['X-Device-Id'] = DEVICE
    req = urllib.request.Request(BASE + path, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
            return int(r.status), r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def _multipart(params: Json, files: dict[str, tuple[str, bytes]]) -> tuple[bytes, str]:
    boundary = uuid.uuid4().hex
    body: list[bytes] = []
    for k, v in params.items():
        body.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode())
    for k, (fname, data) in files.items():
        safe = re.sub(r'["\r\n]', '_', fname)
        head = f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"; filename="{safe}"\r\n'
        body.append(head.encode() + b'Content-Type: application/octet-stream\r\n\r\n' + data + b'\r\n')
    body.append(f'--{boundary}--\r\n'.encode())
    return b''.join(body), f'multipart/form-data; boundary={boundary}'


def _call(
    method: str,
    route: str,
    query: Json | None = None,
    body: Json | None = None,
    files: dict[str, tuple[str, bytes]] | None = None,
    **ids: str,
) -> Any:
    """One of the GOWA routes it uses (ENDPOINTS) -> its `results`; ids fill the route's {placeholders}. Raises
    WhatsAppError with GOWA's own message (status 0: GOWA didn't answer, or the route is not one it uses)."""
    if (method, route) not in ENDPOINTS:
        raise WhatsAppError(0, f'{method} {route} is not a route the companion uses')
    path = route.format(**{k: urllib.parse.quote(v, safe='@') for k, v in ids.items()})
    if query:
        path += '?' + urllib.parse.urlencode(query)
    data, ctype = None, ''
    if files is not None:
        data, ctype = _multipart(body or {}, files)
    elif body is not None:
        data, ctype = json.dumps(body).encode(), 'application/json'
    try:
        status, raw = _http(method, path, data, ctype)
    except OSError as e:
        raise WhatsAppError(0, f"its WhatsApp bridge isn't answering ({e})") from None
    try:
        answer = json.loads(raw or b'{}')
    except ValueError:
        answer = {'message': raw[:200].decode(errors='replace')}
    if not 200 <= status < 300:
        raise WhatsAppError(status, str(answer.get('message') or f'HTTP {status}'))
    return answer.get('results') or {}


def _static(path: str) -> bytes:
    """A file GOWA serves from its statics (a QR code, a downloaded attachment)."""
    if not path.startswith('/statics/'):
        raise WhatsAppError(0, f'not a file of the bridge: {path[:80]}')
    try:
        status, data = _http('GET', path)
    except OSError as e:
        raise WhatsAppError(0, f"its WhatsApp bridge isn't answering ({e})") from None
    if status != 200:
        raise WhatsAppError(status, f'the bridge has no {os.path.basename(path)}')
    return data


def signed(body: bytes, header: str) -> bool:
    """Is X-Hub-Signature-256 GOWA's HMAC-SHA256 of the raw body with the shared webhook secret?"""
    key = _keys().get('WHATSAPP_WEBHOOK_SECRET', '')
    want = 'sha256=' + hmac.new(key.encode(), body, hashlib.sha256).hexdigest()
    return bool(key) and hmac.compare_digest(want, header.strip())


# --- persisted state ----------------------------------------------------------------------------------------------


def _load() -> None:
    if _loaded[0]:
        return
    _loaded[0] = True
    try:
        rows = {k: v for k, v in COMP.store_all().items() if k.startswith('wa:')}
    except Exception as e:
        log('whatsapp state unavailable:', str(e)[:80])
        return
    _meta.update(rows.get('wa:meta') or {})
    _sent[:] = [str(i) for i in rows.get('wa:sent') or []][-IDS_MAX:]
    _seen[:] = [str(i) for i in rows.get('wa:seen') or []][-IDS_MAX:]
    for k, entries in rows.items():
        if k.startswith('wa:log:'):
            _logs[k[7:]] = entries
            _ts.update(((k[7:], e['id']), e['ts']) for e in entries)
    learn_owner('whatsapp', _meta['owner'])


def _flush(force: bool = False) -> None:
    with _lock:
        if not _dirty and not _gone:
            return
        if not force and time.time() - _flushed[0] < 3:
            return
        items: Json = {}
        for d in _dirty:
            if d == 'meta':
                items['wa:meta'] = _meta
            elif d == 'ids':
                items['wa:sent'], items['wa:seen'] = _sent, _seen
            elif d in _logs:
                items[f'wa:log:{d}'] = _logs[d]
        gone = [f'wa:log:{c}' for c in _gone]
        payload = json.loads(json.dumps(items))  # a snapshot, taken under the lock
        _dirty.clear()
        _gone.clear()
        _flushed[0] = time.time()
    try:
        COMP.store_put(payload)
        if gone:
            COMP.store_delete(gone)
    except Exception as e:
        log('whatsapp state not saved:', str(e)[:80])


def _mint() -> str:
    """A new ts: the time now, made unique and growing (chat.py compares ts with float())."""
    with _lock:
        now = max(time.time(), float(_meta['last']) + 1e-6)
        ts = f'{now:.6f}'
        _meta['last'] = float(ts)
        _dirty.add('meta')
        return ts


def _remember(ids: list[str], mid: str) -> None:
    """Add a message id to a capped list (_sent, _seen); lock held by the caller."""
    ids.append(mid)
    del ids[:-IDS_MAX]
    _dirty.add('ids')


def _log_add(chat_: str, entry: Json) -> None:
    with _lock:
        lst = _logs.setdefault(chat_, [])
        lst.append({**entry, 'text': (entry.get('text') or '')[:LOG_TEXT]})
        _ts[(chat_, entry['id'])] = entry['ts']
        del lst[:-LOG_PER_CHAT]
        _dirty.add(chat_)
        while len(_logs) > LOG_CHATS:
            oldest = min(_logs, key=lambda c: float(_logs[c][-1]['ts']) if _logs[c] else 0.0)
            for e in _logs.pop(oldest):
                _ts.pop((oldest, e['id']), None)
            _gone.add(oldest)
            _dirty.discard(oldest)


def _entry(chat_: str, ts: str) -> Json | None:
    return next((e for e in _logs.get(chat_, []) if e['ts'] == str(ts)), None)


def _wa_id(chat_: str, ts: str | None) -> str:
    """The WhatsApp message id behind a ts of this chat ('' when unknown)."""
    e = _entry(chat_, ts) if ts else None
    return str(e['id']) if e else ''


def _changed(channel: str, ts: str | None) -> None:
    for fn in list(_watchers):
        try:
            fn(channel, ts or '')
        except Exception as e:
            log('change watcher failed:', e)


def on_change(fn: Callable[[str, str], None]) -> Callable[[str, str], None]:
    """fn(channel, ts) after it posts, edits or uploads anything, and for every call it takes."""
    _watchers.append(fn)
    return fn


# --- the account --------------------------------------------------------------------------------------------------


def _bare(jid: str) -> str:
    """'491701234567:12@s.whatsapp.net' (a device of the account) -> '491701234567@s.whatsapp.net'."""
    user, at, server = jid.partition('@')
    return f'{user.split(":")[0].split(".")[0]}@{server}' if at else ''


def _self_chats() -> set[str]:
    """The owner's "Message yourself" chat, by number and by hidden id: nobody else can see it."""
    return {c for c in (_meta['owner'], _meta['owner_lid']) if c}


def _linked(owner: str) -> None:
    """The account linked is `owner`'s: a different number than before replaces the owner and forgets every call."""
    with _lock:
        if owner != _meta['owner']:
            if _meta['owner']:
                log('whatsapp: linked to another number; the chats it was called in are forgotten')
            _meta.update(owner=owner, owner_lid='', calls={}, guests={}, commands={})
            learn_owner('whatsapp', owner)
        if _meta['hold'].get('state') in ('logged_out', 'locked'):
            _meta['hold'] = {}
        _dirty.add('meta')


def _ensure_device() -> None:
    """GOWA serves several devices: create the companion's once."""
    if any(d.get('id') == DEVICE for d in _call('GET', '/devices') or []):
        return
    _call('POST', '/devices', body={'device_id': DEVICE})
    log('whatsapp: created its device in the bridge')


def _refresh() -> None:
    """Read where the link stands from GOWA: reachable, logged in, connected, and as whom."""
    try:
        st = _call('GET', '/app/status')
    except WhatsAppError as e:
        _status.update(error=str(e))
        if 'not found' in str(e):  # GOWA lost its devices (a new volume): make the companion's again (it says 500)
            with contextlib.suppress(WhatsAppError):
                _ensure_device()
        return
    if not _status['up_since'] or time.time() - _status['ok_at'] > 2 * STATUS_EVERY + 30:
        _status['up_since'] = time.time()  # the bridge answers again (it restarts with the companion)
    _status.update(
        ok_at=time.time(), error='', connected=bool(st.get('is_connected')), logged_in=bool(st.get('is_logged_in'))
    )
    owner = _bare(str(st.get('jid') or ''))
    if _status['logged_in'] and owner:
        _linked(owner)


def _until(value: object) -> float:
    """An RFC 3339 time from GOWA as epoch seconds (0 when there is none)."""
    try:
        return datetime.datetime.fromisoformat(str(value)).timestamp()
    except ValueError:
        return 0.0


def _reconnecting() -> bool:
    """The phone was linked and WhatsApp hasn't said otherwise, but the bridge, up for less than RECONNECT, isn't
    logged in yet: it restores the session a few seconds after it starts. Not a lost link."""
    return (
        bool(_meta['owner'])
        and not _status['logged_in']
        and not _meta['hold'].get('state')
        and time.time() - float(_status['up_since'] or 0) < RECONNECT
    )


def _blocked() -> str:
    """Why nothing can be sent now ('' when it can): not linked, logged out, locked, or a temporary ban in force. While
    the bridge reconnects it waits for it (up to RECONNECT) first."""
    for _ in range(RECONNECT // 2):  # a status read every 2 s
        if not _reconnecting():
            break
        _sleep(2)
        _refresh()
    hold = _meta['hold']
    if hold.get('state') == 'banned' and float(hold.get('until') or 0) > time.time():
        return f'not sent: {connection_error()}'
    if hold.get('state') == 'locked':
        return 'not sent: WhatsApp locked or banned this number'
    if not _status['logged_in']:
        return 'not sent: WhatsApp is not linked to your phone'
    return ''


def connect() -> str:
    """Load what was kept, create its device in GOWA once and read the link; never fails while unlinked (that is the
    normal state until the owner links their phone on the hub)."""
    _load()
    try:
        _ensure_device()
    except WhatsAppError as e:
        _status.update(error=str(e))
        log('whatsapp: its bridge is not ready:', e)
    _refresh()
    return workspace()


def workspace() -> str:
    """wa.me of the owner's own number: it opens their self chat, where they talk to the companion."""
    digits = _meta['owner'].split('@')[0]
    return f'https://wa.me/{digits}' if digits.isdigit() else ''


def connected() -> bool:
    """GOWA answers and, once linked, is connected to WhatsApp; never while WhatsApp keeps the number locked or
    paused."""
    if time.time() - _status['ok_at'] > 2 * STATUS_EVERY + 30 or _reconnecting():
        return False
    hold = _meta['hold']
    if hold.get('state') == 'locked' or float(hold.get('until') or 0) > time.time():
        return False
    return bool(_status['connected'] or not _status['logged_in'])


def paired() -> bool:
    """Has the owner linked their phone (and it is still linked)?"""
    return bool(_status['logged_in'] and _meta['owner'])


def pairing_detail() -> str:
    if _link['until'] > time.time():
        return 'linking'
    return 'logged out' if _meta['hold'].get('state') == 'logged_out' else 'not linked'


def connection_error() -> str:
    hold = _meta['hold']
    if hold.get('state') == 'locked':
        return 'WhatsApp locked or banned this number. Check the WhatsApp app on your phone.'
    if float(hold.get('until') or 0) > time.time():
        return f'WhatsApp paused this number until {say(float(hold["until"]), "near")}: {hold.get("reason")}'
    if time.time() - _status['ok_at'] > 2 * STATUS_EVERY + 30:
        return _status['error'] or "its WhatsApp bridge isn't answering"
    reconnecting = (_status['logged_in'] and not _status['connected']) or _reconnecting()
    return 'reconnecting to WhatsApp' if reconnecting else ''


def check_setup() -> list[tuple[str, str]]:
    """What stops it working on WhatsApp now, each with what to do."""
    out: list[tuple[str, str]] = []
    hold, timelock = _meta['hold'], _meta['timelock']
    if hold.get('state') == 'locked':
        out.append(('WhatsApp locked or banned this number', 'Check the WhatsApp app on your phone.'))
    elif hold.get('state') == 'banned' and float(hold.get('until') or 0) > time.time():
        out.append(
            (
                f'WhatsApp paused this number until {say(float(hold["until"]), "near")}: {hold.get("reason")}',
                'Wait until then: it sends nothing meanwhile.',
            )
        )
    elif not paired() and _status['ok_at'] and not _reconnecting():
        out.append(
            (
                'WhatsApp was removed from your phone (Linked devices), or the phone was offline for 14 days'
                if hold.get('state') == 'logged_out'
                else 'WhatsApp is not linked to your phone',
                'On the hub: its Channels, WhatsApp, Show a QR code or Link with a code.',
            )
        )
    if float(timelock.get('until') or 0) > time.time():
        out.append(
            (
                f'WhatsApp limits starting new chats until {say(float(timelock["until"]), "near")}',
                'Nothing to do: it never starts chats, so its answers go on.',
            )
        )
    if _bad_signatures[0]:
        out.append(
            (
                f'{_bad_signatures[0]} webhook calls with a wrong signature were refused',
                'The bridge and the companion read one key file (whatsapp-gowa.env): restart both with agentctl apply.',
            )
        )
    if not _status['ok_at']:
        out.append(("Its WhatsApp bridge isn't answering", _status['error'] or 'Restart the companion on the hub.'))
    return out


def serve() -> None:
    """The webhook GOWA posts to, and a read of the link every STATUS_EVERY seconds; once the link is up (at start, or
    after GOWA was down) the calls missed meanwhile are replayed. Blocks."""
    _load()
    server = ThreadingHTTPServer(('', PORT), _Webhook)
    server.daemon_threads = True
    server.timeout = 1
    up, beat = False, 0.0
    while not _stop.is_set():
        if time.time() >= beat:
            beat = time.time() + STATUS_EVERY
            _refresh()
            now_up = paired() and connected()
            if now_up and not up:
                jobs.guarded('whatsapp replay', _catch_up)
            up = now_up
            _flush()
        server.handle_request()
    server.server_close()


def last_error() -> str:
    """Why the last send on this thread failed ('' if it didn't): the rule's reason, or GOWA's."""
    return str(getattr(_failed, 'why', ''))


def on_message(handler: Callable[[Message], None]) -> None:
    _handlers.append(handler)


def on_action(action: str | re.Pattern[str], handler: Callable[[Action], None]) -> None:
    """Kept for the contract: WhatsApp has no buttons, so these never fire (decisions are on the hub)."""
    _actions.append((action, handler))


# --- incoming -----------------------------------------------------------------------------------------------------


class _Webhook(BaseHTTPRequestHandler):
    """POST /whatsapp from GOWA: the signature is checked before anything is read from the body."""

    def do_POST(self) -> None:
        size = int(self.headers.get('Content-Length') or 0)
        if self.path != '/whatsapp' or not 0 < size <= MAX_BODY:
            self._answer(404)
            return
        body = self.rfile.read(size)
        if not signed(body, self.headers.get('X-Hub-Signature-256') or ''):
            _bad_signatures[0] += 1
            log('whatsapp: refused a webhook call with a wrong signature')
            self._answer(401)
            return
        try:
            event = json.loads(body)
        except ValueError:
            self._answer(400)
            return
        self._answer(200)  # before the work: GOWA retries what takes longer than 10 s
        jobs.guarded('whatsapp event', handle_event, event)

    def _answer(self, code: int) -> None:
        self.send_response(code)
        self.send_header('Content-Length', '0')
        self.end_headers()

    def log_message(self, format: str, *args: Any) -> None:
        """Quiet: the handler logs what matters itself."""


def handle_event(event: Json) -> None:
    """One webhook event whose signature checked out (the server's path; tests call it directly)."""
    job = _ingest(event)
    if job:
        job()


def _ingest(event: Json) -> Callable[[], None] | None:
    """Record an event; returns the job that hands a call to the registered handler, or None."""
    kind, p = event.get('event'), event.get('payload') or {}
    if kind == 'message':
        with _lock:  # a replay reads what came after the newest message it heard of
            _meta['heard'] = max(float(_meta.get('heard') or 0), _until(p.get('timestamp')))
        return _on_message(p)
    if kind == 'message.edited':
        return _on_edit(p)
    if kind in ('device.logged_out', 'device.temporary_ban', 'device.reachout_timelock'):
        _on_account(str(kind), p)
    return None


def _deliver(msg: Message) -> None:
    for handler in list(_handlers):
        handler(msg)


def _trigger() -> str:
    """The word that calls it (the owner's, on the hub), checked: a slash and 1-30 letters, digits or dashes."""
    word = str(feature('whatsapp', 'trigger') or '').strip()
    return word if re.fullmatch(r'/[\w-]{1,30}', word) else f'/{ID}'


def _triggered(text: str) -> bool:
    return bool(re.match(rf'\s*{re.escape(_trigger())}(\s|$)', text, re.I))


def ask(text: str | None) -> str:
    """The owner's words without the trigger that called it."""
    return re.sub(rf'^\s*{re.escape(_trigger())}(\s+|$)', '', text or '', flags=re.I).strip()


def readable(text: str | None) -> str:
    """WhatsApp markup is plain text with a few marks: read as written."""
    return text or ''


def _chat_of(p: Json) -> str:
    """The chat of the owner's message: the self chat as the owner's JID however it came (by number or hidden id); ''
    for what is never a conversation with it (status, broadcast lists, channels), and for everything until it knows
    whose account it is (GOWA's status says, read at once when it doesn't yet)."""
    if not _meta['owner']:
        _refresh()
    if not _meta['owner']:
        return ''
    sender = _bare(str(p.get('from') or ''))
    chat_, lid = str(p.get('chat_id') or ''), str(p.get('chat_lid') or '')
    if chat_ in _self_chats() or lid in _self_chats() or (chat_ and chat_ == sender):
        if lid and not _meta['owner_lid']:
            with _lock:
                _meta['owner_lid'] = lid
                _dirty.add('meta')
        return str(_meta['owner'])
    return chat_ if chat_.endswith(CHATS) else ''


def _files_of(p: Json, chat_: str, wid: str) -> list[Json]:
    """Descriptors of a call's media, for fetch(): GOWA downloads one only when asked."""
    out: list[Json] = []
    for kind, ext in (('image', '.jpg'), ('video', '.mp4'), ('document', ''), ('audio', '.ogg')):
        if p.get(kind):
            m = p[kind] if isinstance(p[kind], dict) else {}
            fname = str(m.get('filename') or f'{kind}_{wid[:12]}{ext}')
            out.append({'wa_id': wid, 'chat': chat_, 'name': fname, 'mime': str(m.get('mimetype') or '')})
    return out


def _caption_of(p: Json) -> str:
    for kind in ('image', 'video', 'document'):
        m = p.get(kind)
        if isinstance(m, dict) and m.get('caption'):
            return str(m['caption'])
    return ''


def _on_message(p: Json, at: float | None = None) -> Callable[[], None] | None:
    """A message -> the job handing it on, only when it is a call: the owner's own (is_from_me), in any chat (the self
    chat too), not one it sent, starting with the trigger or replying to one of its messages (_quotes_it); or a
    guest's (_guest_call). The owner's /allow and /deny in a 1:1 chat are done here and are no call. Anything else is
    dropped here, unrecorded. at: when it was written (a replay's; else now)."""
    if p.get('is_from_me') is not True:
        return _guest_call(p, at)
    chat_, wid = _chat_of(p), str(p.get('id') or '')
    if not chat_ or not wid:
        return None
    raw = str(p.get('body') or '') or _caption_of(p)
    with _send_lock:  # an echo of a send still under way waits here until its id is recorded
        if wid in _sent or wid in _seen:
            return None
    if raw.startswith(fmt.signature(NAME)):
        return None  # its own words, however they came back
    quoted = str(p.get('replied_to_id') or '')
    own = chat_ in _self_chats()
    trigger = _triggered(raw)
    command = COMMAND.fullmatch(ask(raw)) if trigger else None
    if command:
        with _lock:
            _remember(_seen, wid)
        return (lambda: _command(chat_, command[1].lower(), wid)) if _person_chat(chat_) or own else None
    if not (trigger or _quotes_it(chat_, quoted)):  # the self chat too: the owner's notes there are no call
        return None
    if p.get('from_name'):
        with _lock:
            _meta['names'][str(_meta['owner'])] = str(p['from_name'])
    msg = _record(chat_, wid, quoted, raw, _files_of(p, chat_, wid), own, True, at=at)
    return lambda: _deliver(msg)


def _quotes_it(chat_: str, quoted: str) -> bool:
    """A WhatsApp reply to one of its own messages in this chat (an answer, status or question): a follow-up of that
    message's task, trigger or not."""
    return bool(quoted) and quoted in _sent and (chat_, quoted) in _ts


def _person_chat(chat_: str) -> bool:
    """A 1:1 chat with someone else: not the self chat, not a group."""
    return chat_.endswith(('@s.whatsapp.net', '@lid')) and chat_ not in _self_chats()


def _guest_call(p: Json, at: float | None = None) -> Callable[[], None] | None:
    """Someone else's message is a call only in their 1:1 chat with the owner, from them, while they have access, and
    starting with the trigger word or replying to one of its messages there; then it runs as their request (routing: has_access). Never in a group. at: when
    they called (a replay's; else now), the start of their chat's CALL_WINDOW."""
    chat_, wid = str(p.get('chat_id') or ''), str(p.get('id') or '')
    if not _meta['owner'] or not wid or not _person_chat(chat_) or p.get('chat_lid') in _self_chats():
        return None
    them = {c for c in (chat_, str(p.get('chat_lid') or '')) if c}
    sender = {c for c in (_bare(str(p.get('from') or '')), str(p.get('from_lid') or '')) if c}
    who = next((c for c in sorted(them) if c in sender and has_access(c) and c not in _self_chats()), '')
    raw = str(p.get('body') or '') or _caption_of(p)
    quoted = str(p.get('replied_to_id') or '')
    called = _triggered(raw) or _quotes_it(chat_, quoted)
    if not who or not called or wid in _seen or wid in _sent or raw.startswith(fmt.signature(NAME)):
        return None
    with _lock:
        # GOWA's sender_display_name is the name the owner saved for them, else their own (from_name)
        shown = p.get('sender_display_name') or p.get('from_name')
        if shown:
            _meta['names'][who] = str(shown)
        last = float((_meta['guests'].get(chat_) or {}).get('at') or 0)
        _meta['guests'][chat_] = {'who': who, 'at': max(last, time.time() if at is None else at)}
        _dirty.add('meta')
    msg = _record(chat_, wid, quoted, raw, _files_of(p, chat_, wid), False, True, who, at)
    return lambda: _deliver(msg)


COMMAND = re.compile(r'/(allow|deny|remove)', re.I)  # the owner's, after the trigger word: "/leafy /allow"


def _command(chat_: str, verb: str, wid: str) -> None:
    """The owner's /allow or /deny (/remove) in a 1:1 chat: give that person access, or take it back. Answered there
    (✅ on the command and one line: the owner said it openly) and in the self chat, the owner's log of who has it."""
    if chat_ in _self_chats():
        _post(dm_owner(), None, fmt.render(f'Send `{_trigger()} /{verb}` in your chat with the person, not here.'))
        return
    word = _trigger()
    if verb == 'allow':
        _learn_name(chat_)
        changed = give_access(chat_, True)
        line = (
            f'**{_who(chat_)}** can call me now: in your chat with them, a message of theirs that starts with '
            f'`{word}`. Anything sensitive waits for your OK. To undo: `{word} /deny` there.'
            if changed
            else f'**{_who(chat_)}** could call me already.'
        )
        there = (
            f'{name(chat_)} can now call me here: start a message with {word}.'
            if changed
            else f'{name(chat_)} could already call me here: a message that starts with {word}.'
        )
    else:
        changed = give_access(chat_, False)
        with _lock:
            _meta['guests'].pop(chat_, None)  # their chat closes at once
            _dirty.add('meta')
        line = f'**{_who(chat_)}** can no longer call me.' if changed else f'**{_who(chat_)}** had no access.'
        there = f"Access removed: I won't answer {word} here any more." if changed else 'There was no access to remove.'
    with _lock:
        _meta.setdefault('commands', {})[chat_] = time.time()  # opens the chat for this answer alone (_may_send)
        _dirty.add('meta')
    _flush(force=True)
    _send('/message/{id}/reaction', chat_, {'phone': chat_, 'emoji': EMOJI['white_check_mark']}, msg=wid)
    _post(chat_, None, fmt.render(there))
    _post(dm_owner(), None, fmt.render(line))


def _who(uid: str) -> str:
    """'Salah (+491700000002)', or the number alone."""
    number = _number(uid)
    return number if name(uid) == number else f'{name(uid)} ({number})'


def _learn_name(chat_: str) -> None:
    """The name WhatsApp shows for the person of a 1:1 chat, from their latest message there (GOWA's store)."""
    try:
        got = _call('GET', '/chat/{chat}/messages', query={'limit': 20}, chat=chat_)
    except WhatsAppError:
        return
    theirs = [m for m in got.get('data') or [] if not m.get('is_from_me') and m.get('sender_display_name')]
    if theirs:
        shown = str(max(theirs, key=lambda m: str(m.get('timestamp') or ''))['sender_display_name'])
        with _lock:
            _meta['names'][chat_] = shown


def _record(
    chat_: str,
    wid: str,
    quoted: str,
    raw: str,
    files: list[Json],
    own: bool,
    mentioned: bool,
    user: str = '',
    at: float | None = None,
) -> Message:
    """Log a call (the owner's, or `user`'s: a person with access), open its chat for CALL_WINDOW (the owner's calls;
    a guest's open it in _guest_call), and make it the chat Message. at: when it was made (a replay's; else now)."""
    root = _ts.get((chat_, quoted)) if quoted else None
    root_entry = _entry(chat_, root) if root else None
    thread = (root_entry.get('thread') or root) if root_entry else None
    ts, by = _mint(), user or str(_meta['owner'])
    with _lock:
        _remember(_seen, wid)
        if not own and not user:
            _meta['calls'][chat_] = time.time()
            _dirty.add('meta')
    entry = {'ts': ts, 'id': wid, 'thread': thread or '', 'user': by, 'name': name(by), 'me': False}
    when = time.time() if at is None else at
    _log_add(chat_, {**entry, 'text': raw, 'at': when, 'files': files, 'mentioned': mentioned})
    _flush(force=True)
    _changed(chat_, thread or ts)
    return {
        'channel': chat_,
        'ts': ts,
        'thread': thread,
        'user': by,
        'text': ask(raw),
        'raw_text': raw,
        'files': files,
        'mentioned': mentioned,
        'dm': own,
        'bot': False,
        'native': None,
    }


def _on_edit(p: Json) -> Callable[[], None] | None:
    """The owner edited a message: a call's log shows the new words; an edit that adds the trigger is a call, once."""
    if p.get('is_from_me') is not True:
        return None
    chat_, wid, raw = _chat_of(p), str(p.get('original_message_id') or ''), str(p.get('body') or '')
    if not chat_ or not wid:
        return None
    ts = _ts.get((chat_, wid))
    if ts:
        e = _entry(chat_, ts)
        if e is not None and not e['me']:
            with _lock:
                e.update(text=raw[:LOG_TEXT], edited=True)
                _dirty.add(chat_)
            _changed(chat_, e['thread'] or ts)
        return None
    if wid in _seen or wid in _sent or not _triggered(raw) or raw.startswith(fmt.signature(NAME)):
        return None
    msg = _record(chat_, wid, '', raw, [], chat_ in _self_chats(), True)
    return lambda: _deliver(msg)


def _on_account(kind: str, p: Json) -> None:
    """What WhatsApp did to the account: logged it out, locked it, paused it for a while, or limits new chats."""
    now = time.time()
    code, reason = int(p.get('code') or 0), str(p.get('reason') or '')
    with _lock:
        if kind == 'device.logged_out':
            _meta['hold'] = {'state': 'locked' if code in (403, 406) else 'logged_out', 'code': code, 'reason': reason}
            _status['logged_in'] = False
        elif kind == 'device.temporary_ban':
            until = _until(p.get('expires_at')) or now + float(p.get('expires_in_seconds') or 0)
            _meta['hold'] = {'state': 'banned', 'code': code, 'reason': reason, 'until': until}
        else:
            _meta['timelock'] = {'until': _until(p.get('ends_at')) or now + 86400} if p.get('is_active') else {}
        _dirty.add('meta')
    _flush(force=True)
    title = {
        'device.logged_out': 'WhatsApp logged it out',
        'device.temporary_ban': 'WhatsApp paused the number',
        'device.reachout_timelock': 'WhatsApp limits starting new chats',
    }[kind]
    COMP.event('failed', title, detail=reason or json.dumps(p)[:300], ok=False)


def _guest_chats() -> list[str]:
    """The 1:1 chats of the people with access now."""
    return [c for c in access_list() if _person_chat(c)]


def replay(channel: str) -> None:
    """Hand on the calls in this chat that GOWA's webhook didn't deliver (the companion was down, or GOWA gave up after
    5 tries): GOWA's store has them. The owner's, and in the chat of a person with access theirs too, each through the
    live checks. Only what came after the newest message it heard of anywhere (nothing before it ever heard one),
    within CALL_WINDOW, oldest first; those already handed on are skipped."""
    heard = float(_meta.get('heard') or 0)
    if not heard:
        return
    since = max(heard, time.time() - CALL_WINDOW)
    guests = channel in _guest_chats()
    query = {'limit': 50} if guests else {'limit': 50, 'is_from_me': 'true'}
    try:
        got = _call('GET', '/chat/{chat}/messages', query=query, chat=channel)
    except WhatsAppError as e:
        log('whatsapp: could not replay', channel, e)
        return
    for m in sorted(got.get('data') or [], key=lambda m: _until(m.get('timestamp'))):
        at, mine = _until(m.get('timestamp')), m.get('is_from_me') is True
        if at <= since or not (mine or guests):
            continue
        payload = {'id': m.get('id'), 'chat_id': channel, 'from': m.get('sender_jid'), 'is_from_me': mine}
        payload |= {'body': m.get('content') or '', 'sender_display_name': m.get('sender_display_name') or ''}
        job = _on_message(payload, at)
        if job:
            job()


def _catch_up() -> None:
    """Replay the self chat, every chat called within CALL_WINDOW and the chats of the people with access."""
    called = [c for c, at in _meta['calls'].items() if time.time() - float(at) < CALL_WINDOW]
    for channel in dict.fromkeys([*_self_chats() - {_meta['owner_lid']}, *called, *_guest_chats()]):
        replay(channel)


# --- people and places --------------------------------------------------------------------------------------------


def bot_user() -> str:
    """The owner's JID: the account is theirs (its own messages are told apart by ThreadMessage `me`)."""
    return str(_meta['owner'] or UNLINKED)


def _number(uid: str) -> str:
    """'+491700000002'; a hidden id has none."""
    return 'a hidden number' if uid.endswith('@lid') else '+' + uid.split('@', maxsplit=1)[0]


def name(uid: str) -> str:
    """The name WhatsApp showed with their messages, else their number."""
    return str(_meta['names'].get(str(uid)) or _number(str(uid)))


def avatar(uid: str) -> str:
    return ''


def mention(uid: str) -> str:
    """The plain name: it never pings anyone."""
    return name(uid)


def find_user(text: str) -> tuple[str | None, str]:
    return None, f'On WhatsApp {NAME} only answers in the chat you called it from: it never writes to anyone else.'


def colleagues() -> list[dict[str, str]]:
    """The people with access here, named for the hub's list; it never writes to them first, so nobody else."""
    return [{'id': u, 'name': _who(u), 'avatar': ''} for u in access_list() if '@' in u and u not in _self_chats()]


def dm_owner() -> str:
    """The owner's self chat (a placeholder no send is allowed to before they linked their phone)."""
    return str(_meta['owner'] or UNLINKED)


def open_dm(uid: str) -> str:
    raise RuntimeError('On WhatsApp it never starts a chat with anyone')


def is_dm(channel: str) -> bool:
    """Only the self chat: a chat with another person is the owner's, not a private chat with the companion."""
    return str(channel) in _self_chats()


def channels() -> list[Channel]:
    return []  # the hub offers no WhatsApp chats to post to


def forget_channels() -> None:
    _groups['at'] = 0.0


def channel_name(channel: str) -> str:
    """A group's subject ('' for a person's chat, or when unknown)."""
    if not str(channel).endswith('@g.us'):
        return ''
    if time.time() - _groups['at'] > 3600:
        _groups['at'] = time.time()
        try:
            got = _call('GET', '/user/my/groups')
            _groups['names'] = {
                str(g.get('JID') or g.get('jid')): str(g.get('Name') or g.get('name') or '')
                for g in got.get('data') or []
            }
        except WhatsAppError as e:
            log('whatsapp: groups unavailable:', e)
    return str(_groups['names'].get(str(channel), ''))


def via(channel: str) -> str:
    """Where a person's 1:1 chat is, as the owner reads it: 'in your WhatsApp chat with Salah (+491700000002)'; ''
    for any other."""
    return f'in your {APP} chat with {_who(channel)}' if _person_chat(str(channel)) else ''


def bot_in(channel: str) -> bool:
    return True  # the owner's account is in every chat the owner can call it from


def link(channel: str, ts: str) -> str:
    return ''  # WhatsApp has no links to messages


def permalink(channel: str, ts: str) -> str:
    return ''


# --- threads ------------------------------------------------------------------------------------------------------


def thread_for(channel: str, ts: str, title: str) -> str:
    """A call starts a reply chain whose root is the call itself."""
    e = _entry(str(channel), ts)
    return str(e.get('thread') or ts) if e else str(ts)


def start_thread(
    channel: str,
    title: str,
    text: str,
    *,
    md: str | None = None,
    note: str | None = None,
    buttons: list[Button] | None = None,
) -> tuple[str | None, str | None]:
    """A head message (only where _may_send allows it: the self chat); its ts is the thread."""
    ts = post(channel, None, text, md=md, note=note, buttons=buttons)
    return (ts, ts) if ts else (None, None)


# --- sending ------------------------------------------------------------------------------------------------------


def _may_send(chat_: str) -> str:
    """'' when the companion may write in `chat_`, else why not: the owner's self chat always, any other chat only
    within CALL_WINDOW of the owner calling it there, or a 1:1 chat within CALL_WINDOW of its person's call while
    they still have access, or within COMMAND_REPLY of the owner's /allow or /deny there. The one rule on where the
    owner's account writes."""
    if chat_ in _self_chats():
        return ''
    if time.time() - float(_meta['calls'].get(chat_) or 0) < CALL_WINDOW:
        return ''
    guest = _meta['guests'].get(chat_) or {}
    if _person_chat(chat_) and time.time() - float(guest.get('at') or 0) < CALL_WINDOW and has_access(guest['who']):
        return ''
    if _person_chat(chat_) and time.time() - float(_meta.get('commands', {}).get(chat_) or 0) < COMMAND_REPLY:
        return ''  # the owner's /allow or /deny there, just now: its answer
    return f'not sent: on WhatsApp {NAME} writes only in a chat you called it from'


def _pace(chat_: str) -> None:
    """Wait so that one chat gets a message at most every PER_CHAT_GAP seconds, all chats PER_MINUTE a minute."""
    now = time.time()
    recent = [t for t in _minute if now - t < 60]
    wait = max(0.0, _paced.get(chat_, 0.0) + PER_CHAT_GAP - now)
    if len(recent) >= PER_MINUTE:
        wait = max(wait, recent[0] + 60 - now)
    if wait:
        _sleep(wait)
    _paced[chat_] = time.time()
    _minute[:] = [*recent, time.time()]


def _send(route: str, chat_: str, body: Json, files: dict[str, tuple[str, bytes]] | None = None, msg: str = '') -> Any:
    """The only caller of GOWA's send and change routes: asks _may_send (and whether WhatsApp lets it send at all)
    first, paces, and records a sent message's id before an echo of it can be taken for a call. Returns GOWA's
    results, or None (why: last_error())."""
    why = _may_send(chat_) or _blocked()
    if why:
        _failed.why = why
        log('whatsapp:', why, chat_)
        return None
    with _send_lock:
        _pace(chat_)
        try:
            got = _call('POST', route, body=body, files=files, id=msg)
        except WhatsAppError as e:
            _failed.why = str(e)
            log('whatsapp send failed:', e)
            return None
        mid = str(got.get('message_id') or '') if isinstance(got, dict) else ''
        if route.startswith('/send/') and mid:
            with _lock:
                _remember(_sent, mid)
    _failed.why = ''
    return got if isinstance(got, dict) else {}


def _sent_entry(chat_: str, thread: str | None, got: Json, text: str, upload: str = '') -> str:
    """Log a message it sent; -> its ts. upload: its media type ('image', 'video', 'document')."""
    ts = _mint()
    entry = {'ts': ts, 'id': str(got.get('message_id') or ts), 'thread': thread or '', 'user': bot_user()}
    _log_add(chat_, {**entry, 'name': NAME, 'me': True, 'text': text, 'at': time.time(), 'upload': upload})
    return ts


def _reply(chat_: str, thread: str | None) -> Json:
    wid = _wa_id(chat_, thread)
    return {'reply_message_id': wid} if wid else {}


def _post(chat_: str, thread: str | None, body: str) -> str | None:
    """Send rendered text, signed, as at most fmt.MESSAGES messages quoting the thread's root; longer: its start, then
    the whole of it as a file. -> the first message's ts."""
    text = fmt.signature(NAME) + body
    parts = fmt.pieces(text)
    if not parts:
        return _as_file(chat_, thread, body)
    first = None
    for part in parts:
        got = _send('/send/message', chat_, {'phone': chat_, 'message': part, **_reply(chat_, thread)})
        if got is None:
            break
        first = first or _sent_entry(chat_, thread, got, part)
    _flush()
    if first:
        _changed(chat_, thread or first)
    return first


def _as_file(chat_: str, thread: str | None, body: str) -> str | None:
    """A text too long for fmt.MESSAGES messages: its first part, then all of it as answer.md."""
    first = _post(chat_, thread, fmt.pieces(body[: fmt.LIMIT - 200])[0] + '\n\n_(the whole answer is in the file)_')
    if first:
        folder = os.path.join(FILES, 'whatsapp')
        os.makedirs(folder, exist_ok=True)
        path = os.path.join(folder, f'answer-{first.replace(".", "")}.md')
        with open(path, 'w', encoding='utf-8') as f:
            f.write(body)
        _send_file(chat_, thread, path, fmt.signature(NAME) + 'The whole answer')
    return first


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
    """Returns the ts of its first message, or None. WhatsApp has no buttons: in the self chat they become one line
    pointing to the hub, elsewhere nothing. broadcast, note_below and previews mean nothing here. A call's status
    message becomes the answer when it fits (one message, not two); else it says DONE once the answer is out."""
    chat_ = str(channel)
    _no_status_due(chat_, thread)
    body = fmt.render(md if md is not None else text, note)
    if buttons and chat_ in _self_chats():
        body += f'\n\n{HUB_LINE}'
    ts = _into_status(chat_, thread, body) or _post(chat_, thread, body)
    if ts:
        _status_done(chat_, thread)
    return ts


def note_only(channel: str, thread: str | None, line: str) -> str | None:
    """A small line (thinking, progress): in the self chat as it is; for a call anywhere else, its one status message
    (_status_message): a person's at once, the owner's only once its answer takes over STATUS_DELAY s (the ts handed
    back stands for it meanwhile, _due); elsewhere nothing, so the owner's account posts no status chatter."""
    if channel in _self_chats():
        return _post(channel, thread, fmt.render('', line))
    _failed.why = ''
    e = _call_entry(channel, thread) if thread else None
    if e is None or not thread:
        return None
    if e['user'] != _meta['owner'] or _status_of(channel, thread):
        return _status_message(channel, thread)
    ts = next((k for k, d in _due.items() if (d['chat'], d['thread']) == (channel, thread)), '')
    if not ts:
        ts = _mint()
        _due[ts] = {'chat': channel, 'thread': thread, 'done': False}
        while len(_due) > LOG_CHATS:
            _due.pop(next(iter(_due)))
        _later(STATUS_DELAY, _status_due, ts)
    return ts


# A call outside the self chat gets 👀 and one status message, edited as the work goes on, in these words only: how
# long, never what (no step, no file, nothing of the owner's side such as approvals or pauses), so it shows nothing of
# the owner talking to the companion privately. It says DONE when the answer comes or the turn ends with nothing for
# the owner. The owner's own call shows it only when the answer is slow: a quick one gets 👀 and the answer alone.


def _later(seconds: float, fn: Callable[[str], None], arg: str) -> None:
    timer = threading.Timer(seconds, jobs.guarded, ('whatsapp status', fn, arg))
    timer.daemon = True
    timer.start()


def _status_due(ts: str) -> None:
    """STATUS_DELAY after the owner's call: its status message, unless the answer came or the turn ended."""
    d = _due.get(ts)
    if d and not d['done']:
        _status_message(d['chat'], d['thread'])


def _call_entry(chat_: str, ts: str) -> Json | None:
    """The call `ts` outside the self chat: the owner's (by the trigger or a quote), or the person's with access in
    their 1:1 chat."""
    e = _entry(chat_, ts)
    if e is None or e['me'] or chat_ in _self_chats():
        return None
    who = (_meta['guests'].get(chat_) or {}).get('who')
    return e if e['user'] == _meta['owner'] or (_person_chat(chat_) and e['user'] == who) else None


def _status_word(since: float) -> str:
    n = int((time.time() - since) // 60)
    return 'Thinking…' if n < 1 else 'Working on it…' if n < 3 else f'Still working… ({n} min)'


def _status_of(chat_: str, thread: str | None) -> Json | None:
    """The status message of the call `thread` in this chat, if it has one."""
    return next((e for e in _logs.get(chat_, []) if e.get('status') and e['thread'] == thread), None)


def _status_message(chat_: str, thread: str) -> str | None:
    """The ts of the call's status message, sent now if it has none yet (one per call)."""
    e = _status_of(chat_, thread)
    if e:
        return str(e['ts'])
    word = _status_word(time.time())
    ts = _post(chat_, thread, word)
    e = _entry(chat_, ts) if ts else None
    if e:
        with _lock:
            e.update(status=True, word=word, shown=time.time())
            _dirty.add(chat_)
    return ts


def _set_status(chat_: str, e: Json, word: str) -> None:
    """Edit a status message to `word`: at most every STATUS_GAP s (DONE at once), and never once WhatsApp no longer
    allows the edit or it said DONE."""
    now = time.time()
    if e.get('word') in (word, DONE) or (word != DONE and now - float(e['shown']) < STATUS_GAP):
        return
    if now - float(e['at']) < STATUS_EDITABLE:
        message = fmt.signature(NAME) + word
        if _send('/message/{id}/update', chat_, {'phone': chat_, 'message': message}, msg=e['id']) is None:
            return
        e['text'] = message
    with _lock:
        e.update(word=word, shown=now)
        _dirty.add(chat_)


def _no_status_due(chat_: str, thread: str | None) -> None:
    """An answer to a call is on its way: a status message still due is never sent."""
    for d in _due.values():
        if (d['chat'], d['thread']) == (chat_, thread):
            d['done'] = True


def _status_done(chat_: str, thread: str | None) -> None:
    """The answer to a call went out: its status message says DONE."""
    if not thread or chat_ in _self_chats():
        return
    e = _status_of(chat_, thread)
    if e:
        _set_status(chat_, e, DONE)


def _into_status(chat_: str, thread: str | None, body: str) -> str | None:
    """The call's status message edited into the answer, when the answer fits one message and WhatsApp still allows
    the edit -> its ts; it is a plain message from then on (a later turn gets a status message of its own)."""
    e = _status_of(chat_, thread) if thread and chat_ not in _self_chats() else None
    message = fmt.signature(NAME) + body
    if (
        e is None
        or e.get('word') == DONE
        or len(message) > fmt.LIMIT
        or time.time() - float(e['at']) >= STATUS_EDITABLE
    ):
        return None
    if _send('/message/{id}/update', chat_, {'phone': chat_, 'message': message}, msg=e['id']) is None:
        return None
    with _lock:
        e.update(text=message[:LOG_TEXT], status=False)
        _dirty.add(chat_)
    _changed(chat_, thread or str(e['ts']))
    return str(e['ts'])


def _status_at(channel: str, ts: str) -> Json | None:
    """The status message a thinking line's ts stands for (one still due has none yet)."""
    d = _due.get(ts)
    e = _status_of(channel, d['thread']) if d else _entry(channel, ts)
    return e if e is not None and e.get('status') else None


def end_line(channel: str, ts: str, text: str, note: str, waiting: bool) -> None:
    """A turn's thinking line closes: in the self chat as it says; a call's status message says DONE (one still due
    is never sent), unless the turn waits for the owner (it then keeps saying how long, as if still working)."""
    e, d = _status_at(channel, ts), _due.get(ts)
    if d and not waiting:
        d['done'] = True
    if e is not None:
        if not waiting:
            _set_status(channel, e, DONE)
    elif not d:
        update(channel, ts, text, note=note)


def _own(channel: str, ts: str, where: str) -> Json | str:
    """Its own message `ts` in `channel` (the log entry), or why it may not be changed."""
    e = _entry(channel, ts)
    if e is None or not e['me']:
        return f'not changed: on WhatsApp {NAME} changes only its own messages'
    if where == 'self chat' and channel not in _self_chats():
        return f'not changed: on WhatsApp {NAME} edits only in your self chat'
    return e


def update(
    channel: str,
    ts: str,
    text: str,
    *,
    md: str | None = None,
    note: str | None = None,
    buttons: list[Button] | None = None,
) -> bool:
    """Edit one of its own messages in the self chat (WhatsApp allows it for about 15 minutes); a call's status
    message only to say how long it has been working (_set_status), whatever the text."""
    status = _status_at(channel, ts)
    if status is not None:
        _set_status(channel, status, _status_word(float(status['at'])))
    if status is not None or ts in _due:
        return True
    e = _own(channel, ts, 'self chat')
    if isinstance(e, str):
        _failed.why = e
        return False
    body = fmt.render(md if md is not None else text, note) + (f'\n\n{HUB_LINE}' if buttons else '')
    message = (fmt.signature(NAME) + body)[: fmt.LIMIT]
    if _send('/message/{id}/update', channel, {'phone': channel, 'message': message}, msg=e['id']) is None:
        return False
    with _lock:
        e.update(text=message[:LOG_TEXT])
        _dirty.add(channel)
    _changed(channel, e['thread'] or ts)
    return True


def react(channel: str, ts: str, emoji: str, remove: bool = False) -> None:
    """A reaction (Slack shortcode name) on a message of the self chat, and 👀 on a call anywhere else (it read it,
    never taken back); nothing else outside the self chat."""
    e = _entry(channel, ts)
    sign = EMOJI.get(str(emoji).strip(':'), '')
    seen = sign == EMOJI['eyes'] and not remove and _call_entry(channel, ts) is not None  # it stays: it read it
    if e is None or not sign or not (channel in _self_chats() or seen):
        return
    _send('/message/{id}/reaction', channel, {'phone': channel, 'emoji': '' if remove else sign}, msg=e['id'])


def delete(channel: str, ts: str) -> bool:
    """Delete one of its own messages for everyone; False when refused."""
    e = _own(channel, ts, 'anywhere')
    if isinstance(e, str):
        _failed.why = e
        return False
    return _send('/message/{id}/revoke', channel, {'phone': channel}, msg=e['id']) is not None


def _send_file(chat_: str, thread: str | None, path: str, caption: str) -> str | None:
    """One file (images and videos as such, anything else as a document) with its caption; -> its ts."""
    ext = os.path.splitext(path)[1].lower()
    kind, route = (
        ('image', '/send/image')
        if ext in ('.png', '.jpg', '.jpeg')
        else ('video', '/send/video')
        if ext == '.mp4'
        else ('document', '/send/file')
    )
    field = 'file' if kind == 'document' else kind
    try:
        if os.path.getsize(path) > MAX_FILE:
            log('whatsapp: file too big to send (50 MB):', os.path.basename(path))
            return None
        with open(path, 'rb') as f:
            data = f.read()
    except OSError as e:
        log('whatsapp: file unreadable:', os.path.basename(path), e)
        return None
    body = {'phone': chat_, 'caption': caption, **_reply(chat_, thread)}
    got = _send(route, chat_, body, files={field: (os.path.basename(path), data)})
    return _sent_entry(chat_, thread, got, caption, upload=kind) if got is not None else None


def upload(
    channel: str, thread: str | None, paths: Iterable[str], comment: str | None = None, *, find: bool = False
) -> str | None:
    """Send the files, the comment as the first one's caption (a message before them when too long). Returns the ts of
    the message carrying the comment; raises when WhatsApp took nothing. `find` is moot: GOWA answers with the id."""
    first = None
    _status_done(str(channel), thread)
    signed_comment = fmt.signature(NAME) + fmt.render(comment) if comment else ''
    caption = fmt.caption(signed_comment) if comment else None
    if comment and caption is None:
        first = post(channel, thread, comment, md=comment)
    for path in paths or []:
        ts = _send_file(channel, thread, path, caption or fmt.signature(NAME) + os.path.basename(path))
        caption = None
        first = first or ts
    if first is None:  # like Slack's API errors: the caller must not report it as sent
        raise RuntimeError(getattr(_failed, 'why', '') or "WhatsApp didn't take the files")
    _flush()
    _changed(channel, thread or first)
    return first


def update_caption(channel: str, ts: str, md: str) -> None:
    """Replace the caption of one of its files in the self chat. Raises when refused."""
    e = _own(channel, ts, 'self chat')
    if isinstance(e, str):
        raise RuntimeError(e)
    message = (fmt.signature(NAME) + fmt.render(md))[: fmt.CAPTION]
    body = {'phone': channel, 'message': message, 'media_type': e.get('upload') or 'image'}
    if _send('/message/{id}/update', channel, body, msg=e['id']) is None:
        raise RuntimeError(_failed.why)
    with _lock:
        e.update(text=message)
        _dirty.add(channel)
    _changed(channel, e['thread'] or ts)


def find_upload(channel: str, since: str | float) -> str | None:
    """The newest of its file messages in this chat after `since` (a ts or an epoch time: both are times here)."""
    after = float(since or 0)
    newer = [e['ts'] for e in _logs.get(str(channel), []) if e.get('upload') and float(e['ts']) > after]
    return max(newer, key=float) if newer else None


def fetch(file: Json, folder: str) -> tuple[str, str]:
    """(path here, '') of one file of an owner's call, saved under FILES/<folder>, else ('', why not)."""
    try:
        got = _call('GET', '/message/{id}/download', query={'phone': file['chat']}, id=str(file['wa_id']))
        data = _static('/' + str(got.get('file_path') or '').lstrip('/'))
    except WhatsAppError as e:
        return '', f"couldn't download it: {e}"
    dest = os.path.join(FILES, folder)
    os.makedirs(dest, exist_ok=True)
    fname = re.sub(r'[^\w.\-]+', '_', str(file.get('name') or file['wa_id']))[:80]
    stem, ext = os.path.splitext(fname)
    path, n = os.path.join(dest, fname), 1
    while os.path.exists(path):
        n += 1
        path = os.path.join(dest, f'{stem}_{n}{ext}')
    with open(path, 'wb') as w:
        w.write(data)
    os.chmod(path, 0o644)
    return path, ''


def download(files: Iterable[Json] | None, folder: str) -> list[str]:
    """Save a call's files under FILES/<folder>; returns the paths as the agent sees them."""
    got = (fetch(f, folder)[0] for f in files or [])
    return [f'{AGENT_FILES}/{folder}/{os.path.basename(p)}' for p in got if p]


# --- history ------------------------------------------------------------------------------------------------------


def _thread_message(e: Json) -> ThreadMessage:
    raw = str(e.get('text') or '')
    me = bool(e.get('me'))
    return {
        'ts': str(e['ts']),
        'user': str(e['user']),
        'name': NAME if me else str(e.get('name') or name(e['user'])),
        'text': raw.strip() if me else ask(raw),
        'raw_text': raw,
        'files': list(e.get('files') or []),
        'bot': me,  # its own messages are the account's, but not the owner's words
        'me': me,
        'mentioned': bool(e.get('mentioned')),
        'edited': bool(e.get('edited')),
        'deleted': False,
        'notice': False,
        'native': None,
    }


def replies(channel: str, thread: str) -> list[ThreadMessage] | None:
    """The thread from its own log, its root first; None when it has nothing there."""
    with _lock:
        entries = [e for e in _logs.get(str(channel), []) if thread in (e['ts'], e['thread'])]
    return [_thread_message(e) for e in sorted(entries, key=lambda e: float(e['ts']))] or None


def _lead_up(channel: str, call: Json) -> list[ThreadMessage]:
    """The messages just before a new call, from GOWA's store, people's names and all: read for this turn only, never
    kept."""
    dm = channel in _self_chats()
    span, most = (RECENT_DM, DM_LINES) if dm else (RECENT, 12)
    try:
        got = _call('GET', '/chat/{chat}/messages', query={'limit': 30}, chat=channel)
    except WhatsAppError as e:
        log('whatsapp: no lead-up for a call:', e)
        return []
    out: list[ThreadMessage] = []
    for m in got.get('data') or []:
        at, mid = _until(m.get('timestamp')), str(m.get('id') or '')
        if mid == call['id'] or not call['at'] - span <= at < call['at']:
            continue
        mine = mid in _sent or str(m.get('content') or '').startswith(fmt.signature(NAME))
        user = str(_meta['owner']) if m.get('is_from_me') else _bare(str(m.get('sender_jid') or ''))
        raw = str(m.get('content') or '')
        # in the self chat each of the owner's messages is a call of its own, never the start of this one
        called = mid in _seen or (dm and bool(m.get('is_from_me')))
        out.append(
            {
                'ts': f'{at:.6f}',
                'user': user,
                'name': NAME if mine else str(m.get('sender_display_name') or name(user)),
                'text': raw if mine else ask(raw),
                'raw_text': raw,
                'files': [],
                'bot': mine,
                'me': mine,
                'mentioned': called,
                'edited': False,
                'deleted': False,
                'notice': False,
                'native': None,
            }
        )
    return sorted(out, key=lambda m: float(m['ts']))[-most:]


def thread_messages(channel: str, thread: str, trigger_ts: str, since: str | None = None) -> list[ThreadMessage]:
    """The thread from its own log; for a new call, the call and the few messages before it (GOWA's store). since: a
    ts; only messages from it on."""
    channel, thread = str(channel), str(thread or '')
    if thread and thread != trigger_ts:
        msgs = replies(channel, thread) or []
    else:
        call = _entry(channel, trigger_ts)
        msgs = ([*_lead_up(channel, call), _thread_message(call)]) if call else []
    return [m for m in msgs if float(m['ts']) >= float(since)] if since else msgs


def sent_at(msg: ThreadMessage) -> float:
    return float(msg['ts'])  # minted from the time it came or went


def transcript(msgs: Iterable[ThreadMessage], folder: str | None = None) -> tuple[list[str], list[str]]:
    """Messages -> ('[Oct 28 12:30] Name: text' lines, downloaded file paths), skipping its own."""
    lines: list[str] = []
    files: list[str] = []
    for m in msgs:
        if m['me']:
            continue
        lines.append(f'[{say(float(m["ts"]), "stamp")}] {m["name"]}: {m["raw_text"].strip()}')
        got = download(m['files'], folder) if folder and m['files'] else []
        if got:
            lines.append('    attached: ' + ', '.join(os.path.basename(g) for g in got))
        files += got
    return lines, files


# --- linking the owner's phone (the hub's ask) --------------------------------------------------------------------


def link_device(phone: str = '') -> None:
    """The hub's "Link your phone": a QR code to scan, or with `phone` (international digits) a code to type on the
    phone, written for the hub (Companion.whatsapp_link) and renewed until the phone is linked or LINK_FOR has passed;
    then the file goes. A newer ask takes over from this one."""
    with _lock:
        _link['gen'] += 1
        gen = _link['gen']
        _link['until'] = end = time.time() + LINK_FOR
    try:
        _ensure_device()
        if phone:
            got = _call('GET', '/app/login-with-code', query={'phone': re.sub(r'\D', '', phone)})
            COMP.whatsapp_link({'state': 'code', 'code': str(got.get('pair_code') or ''), 'expires': end})
        renew = 0.0
        while _link['gen'] == gen and time.time() < end:
            _refresh()
            if paired():
                break
            if not phone and time.time() >= renew:
                got = _call('GET', '/app/login')
                ttl = max(10, int(got.get('qr_duration') or 30))
                png = _static(urllib.parse.urlsplit(str(got.get('qr_link') or '')).path)
                qr = 'data:image/png;base64,' + base64.b64encode(png).decode()
                renew = time.time() + 2 * ttl - 10  # WhatsApp's QR lasts twice GOWA's qr_duration
                COMP.whatsapp_link({'state': 'qr', 'qr': qr, 'expires': renew})
            _stop.wait(LINK_POLL)
    except WhatsAppError as e:
        if 'already logged in' not in str(e):
            log('whatsapp: linking failed:', e)
            COMP.whatsapp_link({'state': 'failed', 'error': str(e)[:300]})
            with _lock:
                _link['until'] = 0.0
            return
        _refresh()
    if _link['gen'] == gen:
        _link['until'] = 0.0
        COMP.whatsapp_link(None)
