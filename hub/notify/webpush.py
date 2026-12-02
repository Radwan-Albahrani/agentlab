"""Web push for what needs you (the installed hub app, or a browser that allows it; on an iPhone only once the hub is on
the Home Screen): the hub's VAPID key, made once; each person's own subscriptions; and the Pusher thread, which sends
one notification per case when a decision starts waiting on its owner. A later one for the same case replaces it (its
tag, and the push Topic while undelivered). The preview never holds the message: who waits, at which companion, and
the tap opens that decision."""

import base64
import hashlib
import json
import os
import re
import struct
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
from typing import Any

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from store.files import read_json, write_json

FOLDER = os.path.join(os.environ.get('NOTIFY_DATA', '/data'), 'push')
CONTACT = 'mailto:hub@agentlab.invalid'  # push services want a contact in the key's claims; no one's real address
POLL = 5  # s between looks for new decisions
MAX_SUBSCRIPTIONS = 10  # a person's devices
Case = dict[str, Any]  # {title, body, url}: one notification
_lock = threading.Lock()


def _b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b'=').decode()


def _unb64(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + '=' * (-len(s) % 4))


def _key() -> ec.EllipticCurvePrivateKey:
    """The hub's VAPID key (<data>/push/vapid.pem, 0600), made the first time it is needed."""
    path = os.path.join(FOLDER, 'vapid.pem')
    with _lock:
        if not os.path.isfile(path):
            os.makedirs(FOLDER, exist_ok=True)
            pem = ec.generate_private_key(ec.SECP256R1()).private_bytes(
                serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
            )
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, 'wb') as f:
                f.write(pem)
        with open(path, 'rb') as f:
            key = serialization.load_pem_private_key(f.read(), None)
    assert isinstance(key, ec.EllipticCurvePrivateKey)
    return key


def public_key() -> str:
    """What the browser subscribes with (applicationServerKey)."""
    raw = _key().public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    return _b64(raw)


def _path(person: str) -> str:
    return os.path.join(FOLDER, re.sub(r'[^a-z0-9@._+-]', '_', person.lower()).lstrip('.') + '.json')


def subscriptions(person: str) -> list[dict[str, Any]]:
    subs: list[dict[str, Any]] = read_json(_path(person), [])
    return subs


def people() -> list[str]:
    """Everyone with a subscription, by their file (the email made safe as a name)."""
    if not os.path.isdir(FOLDER):
        return []
    return [f[: -len('.json')] for f in sorted(os.listdir(FOLDER)) if f.endswith('.json')]


def subscribe(person: str, sub: Any) -> str:
    """Adds this browser's subscription to the person's own (the newest MAX_SUBSCRIPTIONS)."""
    keys = sub.get('keys') if isinstance(sub, dict) else None
    endpoint = sub.get('endpoint') if isinstance(sub, dict) else None
    if not (isinstance(endpoint, str) and endpoint.startswith('https://') and isinstance(keys, dict)):
        raise ValueError('Not a push subscription.')
    if not (isinstance(keys.get('p256dh'), str) and isinstance(keys.get('auth'), str)):
        raise ValueError('Not a push subscription.')
    with _lock:
        subs = [s for s in subscriptions(person) if s['endpoint'] != endpoint]
        subs.append({'endpoint': endpoint, 'keys': {'p256dh': keys['p256dh'], 'auth': keys['auth']}, 'at': time.time()})
        os.makedirs(FOLDER, exist_ok=True)
        write_json(_path(person), subs[-MAX_SUBSCRIPTIONS:])
    return 'Notifications are on for this device.'


def unsubscribe(person: str, endpoint: str) -> str:
    with _lock:
        subs = subscriptions(person)
        kept = [s for s in subs if s['endpoint'] != endpoint]
        if len(kept) != len(subs):
            write_json(_path(person), kept)
    return 'Notifications are off for this device.'


def _hkdf(salt: bytes, info: bytes, length: int, secret: bytes) -> bytes:
    return HKDF(hashes.SHA256(), length, salt, info).derive(secret)


def encrypt(sub: dict[str, Any], payload: bytes) -> bytes:
    """The payload for one subscription, as RFC 8291 says (aes128gcm, one record)."""
    ua_public, auth = _unb64(sub['keys']['p256dh']), _unb64(sub['keys']['auth'])
    mine = ec.generate_private_key(ec.SECP256R1())
    as_public = mine.public_key().public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
    )
    shared = mine.exchange(ec.ECDH(), ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), ua_public))
    ikm = _hkdf(auth, b'WebPush: info\x00' + ua_public + as_public, 32, shared)
    salt = os.urandom(16)
    cek = _hkdf(salt, b'Content-Encoding: aes128gcm\x00', 16, ikm)
    nonce = _hkdf(salt, b'Content-Encoding: nonce\x00', 12, ikm)
    body = AESGCM(cek).encrypt(nonce, payload + b'\x02', None)
    return salt + struct.pack('!IB', 4096, len(as_public)) + as_public + body


def vapid(endpoint: str) -> str:
    """The Authorization header for a push to `endpoint`: a JWT signed with the hub's key (RFC 8292)."""
    u = urllib.parse.urlparse(endpoint)
    head = _b64(json.dumps({'typ': 'JWT', 'alg': 'ES256'}).encode())
    claims = _b64(
        json.dumps({'aud': f'{u.scheme}://{u.netloc}', 'exp': int(time.time()) + 12 * 3600, 'sub': CONTACT}).encode()
    )
    r, s = decode_dss_signature(_key().sign(f'{head}.{claims}'.encode(), ec.ECDSA(hashes.SHA256())))
    return f'vapid t={head}.{claims}.{_b64(r.to_bytes(32, "big") + s.to_bytes(32, "big"))}, k={public_key()}'


def send(sub: dict[str, Any], message: Case, case: str) -> int:
    """One push; the HTTP status (0 when unreachable). The Topic (a hash of the case) replaces an undelivered one."""
    req = urllib.request.Request(
        sub['endpoint'],
        data=encrypt(sub, json.dumps(message).encode()),
        method='POST',
        headers={
            'Authorization': vapid(sub['endpoint']),
            'Content-Encoding': 'aes128gcm',
            'Content-Type': 'application/octet-stream',
            'TTL': '86400',
            'Urgency': 'high',
            'Topic': hashlib.sha256(case.encode()).hexdigest()[:32],
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return int(r.status)
    except urllib.error.HTTPError as e:
        e.close()
        return e.code
    except OSError:
        return 0


class Pusher(threading.Thread):
    """Every POLL s, for each person with a subscription: the cases waiting on them (`cases`); a case that was not
    waiting at the last look is pushed to each of their devices. It starts from what waits now: no backlog. A
    subscription the push service calls gone (404, 410) is dropped."""

    def __init__(self, cases: Callable[[str], dict[str, Case]]) -> None:
        super().__init__(daemon=True)
        self.cases = cases
        self.seen: dict[str, set[str]] = {}

    def run(self) -> None:
        while True:
            for person in people():
                try:
                    self.check(person)
                except Exception:  # one person's failure never stops the others'
                    continue
            time.sleep(POLL)

    def check(self, person: str) -> None:
        now = self.cases(person)
        new = [k for k in now if k not in self.seen.get(person, set(now))]
        self.seen[person] = set(now)
        for case in new:
            message = {**now[case], 'tag': case, 'badge': len(now)}
            for sub in subscriptions(person):
                if send(sub, message, case) in (404, 410):
                    unsubscribe(person, sub['endpoint'])
