"""A fake GOWA for tests: stands in for bot.whatsapp._http, records every request, answers like the real one (checked
against the v9.11.0 image: {code, message, results}), and builds signed webhook events."""

import hashlib
import hmac
import itertools
import json
import re
from urllib.parse import parse_qs, unquote, urlsplit

OWNER_NUMBER = '491700000001'
OWNER = f'{OWNER_NUMBER}@s.whatsapp.net'  # the linked account: the owner
OWNER_LID = '123456789012345@lid'
SECRET = 'f' * 64  # the webhook key in the test secrets
GROUP = '120363000000000001@g.us'
FRIEND = '491700000002@s.whatsapp.net'
PNG = b'\x89PNG\r\n\x1a\nfake'


def answer(results=None, status=200, message='Success', code='SUCCESS'):
    return status, json.dumps({'code': code, 'message': message, **({'results': results} if results else {})}).encode()


class FakeGOWA:
    """Callable standing in for bot.whatsapp._http(method, path, data, ctype). `fail[route prefix]` is a list of
    (status, message) answered in turn; `during_send` runs inside a /send/ call, before it answers (an early echo);
    `login_after`: the number of status reads after which it is logged in again (a session restored after a restart)."""

    def __init__(self):
        self.calls = []  # (method, path, body: dict for JSON, {field: value} for multipart, None)
        self.fail = {}
        self.devices = {'leafy'}
        self.logged_in, self.connected = True, True
        self.ids = (f'3EB0{n:012d}' for n in itertools.count(1))
        self.history = {}  # chat -> [MessageInfo] for /chat/<jid>/messages
        self.groups = [{'JID': GROUP, 'Name': 'Team'}]
        self.during_send = None
        self.login_after = None

    def __call__(self, method, path, data=None, ctype=''):
        url = urlsplit(path)
        query = {k: v[0] for k, v in parse_qs(url.query).items()}
        body = json.loads(data) if data and ctype == 'application/json' else self._form(data, ctype) if data else None
        self.calls.append((method, url.path, body if body is not None else query))
        for prefix, queue in self.fail.items():
            if url.path.startswith(prefix) and queue:
                status, msg = queue.pop(0)
                return answer(status=status, message=msg, code='ERROR')
        return self._route(method, unquote(url.path), query, body)

    @staticmethod
    def _form(data, ctype):
        """The text fields of a multipart body, and each file's field name with its filename."""
        boundary = ctype.split('boundary=')[1]
        out = {}
        for part in data.split(f'--{boundary}'.encode()):
            m = re.search(
                rb'name="([^"]+)"(?:; filename="([^"]+)")?\r\n(?:Content-Type: [^\r\n]*\r\n)?\r\n(.*)\r\n$', part, re.S
            )
            if m:
                out[m[1].decode()] = f'file:{m[2].decode()}' if m[2] else m[3].decode()
        return out

    def _route(self, method, path, query, body):
        if path.startswith('/statics/'):
            return 200, PNG
        if path == '/devices' and method == 'GET':
            return answer([{'id': d, 'state': 'disconnected'} for d in sorted(self.devices)] or None)
        if path == '/devices':
            self.devices.add(body['device_id'])
            return answer({'id': body['device_id']})
        if 'leafy' not in self.devices:  # as GOWA: every other route names the device, and an unknown one is a 500
            return answer(status=500, message='device leafy not found', code='INTERNAL_SERVER_ERROR')
        if path == '/app/status':
            if self.login_after is not None:
                self.login_after -= 1
                self.logged_in = self.login_after < 0
            jid = f'{OWNER_NUMBER}:7@s.whatsapp.net' if self.logged_in else ''
            return answer({'is_connected': self.connected, 'is_logged_in': self.logged_in, 'jid': jid})
        if path == '/app/login':
            if self.logged_in:
                return answer(status=400, message='you are already logged in.')
            return answer({'qr_link': 'http://whatsapp:3000/statics/qrcode/scan-qr-1.png', 'qr_duration': 30})
        if path == '/app/login-with-code':
            return answer({'pair_code': 'ABCD-EFGH'})
        if path.startswith('/send/'):
            mid = next(self.ids)
            if self.during_send:
                hook, self.during_send = self.during_send, None
                hook(mid)
            return answer({'message_id': mid, 'status': 'sent'})
        if path.startswith('/message/') and path.endswith('/download'):
            return answer({'file_path': 'statics/media/photo.jpg'})
        if path.startswith('/message/'):
            return answer({'message_id': path.split('/')[2], 'status': 'done'})
        if path.startswith('/chat/'):
            return answer({'data': self.history.get(path.split('/')[2], [])})
        if path == '/user/my/groups':
            return answer({'data': self.groups})
        return answer(status=404, message=f'no route {path}')

    def sends(self, chat=None):
        """Every send and change request: [(path, body)], optionally to one chat."""
        return [
            (p, b)
            for m, p, b in self.calls
            if p.startswith(('/send/', '/message/'))
            and not p.endswith('/download')
            and (chat is None or b['phone'] == chat)
        ]

    def of(self, path):
        return [b for _m, p, b in self.calls if p == path]


def install(monkeypatch, wa, config, store_class):
    """A fresh fake GOWA in place of the transport's _http, with the transport's state reset; -> the fake, whose
    `store` (a store_class, the companion store's fake) also records what is written for the hub's link card."""

    class LinkStore(store_class):
        def __init__(self):
            super().__init__()
            self.links = []

        def whatsapp_link(self, link):
            self.links.append(link)

    fake = FakeGOWA()
    fake.store = LinkStore()
    monkeypatch.setattr(wa, '_http', fake)
    monkeypatch.setattr(wa, 'COMP', fake.store)
    monkeypatch.setattr(wa, '_sleep', lambda s: None)
    monkeypatch.setattr(wa, 'LINK_POLL', 0)
    fresh = {
        'owner': '',
        'owner_lid': '',
        'calls': {},
        'guests': {},
        'last': 0.0,
        'hold': {},
        'timelock': {},
        'names': {},
    }
    monkeypatch.setattr(wa, '_meta', {**fresh, 'heard': 0.0})
    monkeypatch.setattr(
        wa, '_status', {'ok_at': 0.0, 'up_since': 0.0, 'connected': False, 'logged_in': False, 'error': ''}
    )
    for name in ('_logs', '_ts', '_paced'):
        monkeypatch.setattr(wa, name, {})
    for name in ('_sent', '_seen', '_minute'):
        monkeypatch.setattr(wa, name, [])
    monkeypatch.setattr(wa, '_groups', {'at': 0.0, 'names': {}})
    monkeypatch.setattr(wa, '_link', {'gen': 0, 'until': 0.0})
    monkeypatch.setattr(wa, '_bad_signatures', [0])
    monkeypatch.setattr(wa, '_due', {})
    fake.due = []  # what the transport asked to run later: (fn, arg), run by the test when its time has come
    monkeypatch.setattr(wa, '_later', lambda seconds, fn, arg: fake.due.append((fn, arg)))
    monkeypatch.setattr(wa, '_dirty', set())
    monkeypatch.setattr(wa, '_gone', set())
    monkeypatch.setattr(wa, '_loaded', [True])
    monkeypatch.setattr(wa, 'log', lambda *a: None)
    monkeypatch.setitem(config.OWNERS, 'whatsapp', '')
    return fake


_n = itertools.count(1)


def payload(text, chat=OWNER, from_me=True, sender=None, **extra):
    """A `message` event's payload as GOWA builds it (event_message.go buildEventPayload)."""
    p = {
        'id': f'ABCD{next(_n):08d}',
        'timestamp': '2026-12-02T05:03:10Z',
        'is_from_me': from_me,
        'chat_id': chat,
        'from': sender or (OWNER if from_me else FRIEND),
        'from_name': 'Sam' if from_me else 'Salah',
        'body': text,
    }
    return {**p, **extra}


def event(kind, p):
    return {'event': kind, 'device_id': f'{OWNER_NUMBER}:7@s.whatsapp.net', 'session_id': 'leafy', 'payload': p}


def signature(body, secret=SECRET):
    return 'sha256=' + hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()
