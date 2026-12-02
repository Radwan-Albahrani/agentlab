"""Each person's snoozed Needs-you rows (<NOTIFY_DATA>/inbox/<email>.json, {row key: until epoch}): out of their
inbox until then, still waiting (the counts keep them). Only snoozing: nothing here answers a decision."""

import os
import re
import threading
import time

from .files import read_json, write_json

FOLDER = os.path.join(os.environ.get('NOTIFY_DATA', '/data'), 'inbox')
MAX_DAYS = 7  # the furthest "later" a row can be put off
_lock = threading.Lock()


def _path(person: str) -> str:
    return os.path.join(FOLDER, re.sub(r'[^a-z0-9@._+-]', '_', person.lower()).lstrip('.') + '.json')


def snoozed(person: str) -> dict[str, float]:
    """{row key: until} for the rows still put off."""
    now = time.time()
    return {k: float(v) for k, v in read_json(_path(person), {}).items() if isinstance(v, (int, float)) and v > now}


def snooze(person: str, key: str, until: float) -> str:
    """Puts the row off until `until` (at most MAX_DAYS ahead); 0 or a time passed brings it back now."""
    if not key or len(key) > 300:
        raise ValueError('Which row?')
    until = min(float(until), time.time() + MAX_DAYS * 86400)
    with _lock:
        rows = snoozed(person)
        if until > time.time():
            rows[key] = until
        else:
            rows.pop(key, None)
        os.makedirs(FOLDER, exist_ok=True)
        write_json(_path(person), rows)
    return 'Back in your inbox.' if key not in rows else 'Put off for later.'
