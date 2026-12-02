"""X-Agentlab-Proof '<expiry>.<HMAC>': the gate signs who it let in, the hub checks it. One implementation, copied byte
for byte to hub/proof.py (scripts/archcheck.py), so the two sides can never disagree on the format. Stdlib only."""

import base64
import hashlib
import hmac
import time

TTL = 120  # s a proof stays valid
LABEL = 'agentlab proof v1'


def derive(key: bytes, label: str) -> bytes:
    """A separate key per use, so a cookie key can never verify a proof or the reverse."""
    return hmac.new(key, label.encode(), hashlib.sha256).digest()


def key_bytes(text: str) -> bytes:
    """session.key's text as a key: hex, else its own bytes; '' is no key."""
    text = text.strip()
    try:
        return bytes.fromhex(text)
    except ValueError:
        return text.encode()


def _mac(key: bytes, user: str, admin: str, agent: str, exp: str) -> str:
    msg = f'{user}\n{admin}\n{agent}\n{exp}'.encode()
    return base64.urlsafe_b64encode(hmac.new(derive(key, LABEL), msg, hashlib.sha256).digest()).rstrip(b'=').decode()


def proof(key: bytes, user: str, admin: str, agent: str, now: float | None = None) -> str:
    """The proof for the gate's answer (X-Agentlab-User, -Admin, -Agent), valid for TTL seconds."""
    exp = str(int(time.time() if now is None else now) + TTL)
    return f'{exp}.{_mac(key, user, admin, agent, exp)}'


def check(key: bytes, value: str, user: str, admin: str, agent: str, now: float | None = None) -> bool:
    """Whether `value` is an unexpired proof under `key` for exactly this answer."""
    exp, _, mac = value.partition('.')
    if not key or not exp.isdigit() or int(exp) < (time.time() if now is None else now):
        return False
    return hmac.compare_digest(mac.encode(), _mac(key, user, admin, agent, exp).encode())
