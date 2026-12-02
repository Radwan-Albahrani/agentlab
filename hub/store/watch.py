"""The host watcher's output (/watch) and request files to it."""

import os
import time
from collections.abc import Collection
from pathlib import Path
from typing import Any

from .files import read_json, read_jsonl

WATCH = os.environ.get('WATCH_DIR', '/watch')
ALIVE_WITHIN = 120  # s


def usage() -> dict[str, Any]:
    return read_json(os.path.join(WATCH, 'usage.json'), {})


def containers() -> dict[str, Any]:
    return read_json(os.path.join(WATCH, 'containers.json'), {})


def events(kinds: Collection[str] | None = None, limit: int = 200) -> list[dict[str, Any]]:
    ev = read_jsonl(os.path.join(WATCH, 'events.jsonl'), 1000)
    return [e for e in ev if not kinds or e.get('kind') in kinds][:limit]


def alive() -> bool:
    return time.time() - usage().get('at', 0) < ALIVE_WITHIN


def logs(container: str) -> tuple[str, float]:
    """(text, mtime) of the log tail the watcher wrote after a logs~<name> request."""
    p = Path(WATCH, 'logs', os.path.basename(container) + '.txt')
    try:
        return p.read_text(encoding='utf-8', errors='replace'), p.stat().st_mtime
    except OSError:
        return '', 0


def people() -> dict[str, Any]:
    """{owner email: {size, used, avail} or None while not mounted}"""
    return {k.lower(): v for k, v in (usage().get('people') or {}).items()}


def peek(person: str) -> dict[str, Any] | None:
    """What `agentctl disk peek` found inside an unused disk image, once asked."""
    got = read_json(os.path.join(WATCH, 'peek', os.path.basename(person) + '.json'), None)
    return got if isinstance(got, dict) else None


def companion_container(name: str) -> str | None:
    for r in containers().get('items') or []:
        if r.get('stack') == f'agentlab-companion-{name}' or r['name'] == f'companion-{name}':
            return r['name']
    return None


def request(name: str) -> None:
    """Drop a request file for the host watcher."""
    folder = os.path.join(WATCH, 'requests')
    os.makedirs(folder, exist_ok=True)
    Path(folder, name).touch()
