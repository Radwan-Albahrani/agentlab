"""Each person's phone-push settings (<data>/notify/<email>.json): their own iPhone, mute, "done" threshold and
encryption key. Pushes about an agent go to its owner's phone only."""

import json
import os
import re
import secrets
import string
import threading
from typing import Any

DATA = os.environ.get('NOTIFY_DATA', '/data')
FOLDER = os.path.join(DATA, 'notify')
Settings = dict[str, Any]  # DEFAULTS' keys, as a person's file has them
DEFAULTS: Settings = {
    'device_key': '',
    'sound': 'multiwayinvitation',
    'muted': False,
    'min_minutes': 1,
    'encrypt': False,
    'enc_key': '',
    'enc_iv': '',
}
lock = threading.Lock()


def random_text(n: int = 16) -> str:
    abc = string.ascii_letters + string.digits
    return ''.join(secrets.choice(abc) for _ in range(n))


def path(person: str, kind: str = 'json') -> str:
    """The person's file; the email made safe as a file name (it can't reach outside FOLDER)."""
    return os.path.join(FOLDER, re.sub(r'[^a-z0-9@._+-]', '_', person.lower()).lstrip('.') + f'.{kind}')


def load(person: str) -> Settings:
    try:
        with open(path(person)) as f:
            s = {**DEFAULTS, **json.load(f)}
    except (OSError, ValueError):
        s = dict(DEFAULTS)
    if not s['enc_key']:  # generated once; typed into Bark to turn on encryption
        s['enc_key'], s['enc_iv'] = random_text(), random_text()
        save(person, s)
    return s


def save(person: str, s: Settings) -> None:
    os.makedirs(FOLDER, exist_ok=True)
    tmp = path(person) + '.tmp'
    with open(tmp, 'w') as f:
        json.dump(s, f, indent=1)
    os.replace(tmp, path(person))


def update(person: str, **kw: Any) -> Settings:
    with lock:
        s = load(person)
        s.update(kw)
        save(person, s)
        return s
