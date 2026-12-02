"""The companion's persisted state (tasks keyed by Slack thread, see key_of; polls, drafts...); access it under `lock`."""

import json
import threading
from typing import Unpack

from pydantic import TypeAdapter

from .config import COMP
from .shapes import Json, Line, Review, Route, State, Task
from .t3db import stamp

lock = threading.RLock()
_written: dict[str, str] = {}  # store key -> JSON last written


def _rows(s: State) -> Json:
    """Store rows: task:<key> per task, other top-level keys as themselves."""
    rows: Json = {f'task:{k}': t for k, t in s['tasks'].items()}
    rows.update((k, v) for k, v in s.items() if k != 'tasks')
    return rows


SHAPE: TypeAdapter[State] = TypeAdapter(State)
# task fields a newer companion no longer keeps: dropped on load, so the next save rewrites the task without them
RETIRED_TASK_FIELDS = ('nudged',)  # the in-turn review nudge count (e3be005)


def _load() -> State:
    """The stored records, checked against shapes.State: one that doesn't fit stops the companion here."""
    # the transports keep their own rows in the same store: Telegram tg:*, WhatsApp wa:*
    mine = {k: v for k, v in COMP.store_all().items() if not k.startswith(('tg:', 'wa:'))}
    raw: Json = {'refused': [], 'drafts': {}, 'polls': {}}
    raw.update((k, v) for k, v in mine.items() if not k.startswith('task:'))
    raw['tasks'] = {
        k[5:]: {f: x for f, x in v.items() if f not in RETIRED_TASK_FIELDS}
        for k, v in mine.items()
        if k.startswith('task:')
    }
    s = SHAPE.validate_python(raw)
    _written.update((k, json.dumps(v, sort_keys=True)) for k, v in mine.items())
    return s


state = _load()


def save() -> None:
    with lock:
        rows = _rows(state)
        dumped = {k: json.dumps(v, sort_keys=True) for k, v in rows.items()}
        changed = {k: rows[k] for k, d in dumped.items() if _written.get(k) != d}
        gone = [k for k in _written if k not in rows]
        COMP.store_put(changed)
        if gone:
            COMP.store_delete(gone)
        for k in gone:
            del _written[k]
        _written.update((k, dumped[k]) for k in changed)


def key(channel: str, thread_ts: str) -> str:
    return f'{channel}:{thread_ts}'


def key_of(task: Task) -> str:
    """The task's key in state['tasks']: its thread's, unless it shares the thread (reviews of one batch)."""
    return task.get('key') or key(task['channel'], task['thread_ts'])


def review_of(task: Task) -> Review:
    """The PR review a task runs, or {}."""
    return task.get('review') or {}


def new_task(
    channel: str,
    thread_ts: str,
    thread: str,
    title: str,
    outbox: str,
    trigger_ts: str,
    line: Line | None,
    route: Route,
    /,
    **extra: Unpack[Task],
) -> Task:
    """line: its thinking line (tasks.post_line) or None; route: where its chat started and why (projects.route)."""
    now = stamp()
    t: Task = {
        'thread': thread,
        'title': title,
        'route': route,
        'channel': channel,
        'thread_ts': thread_ts,
        'outbox': outbox,
        'trigger_ts': trigger_ts,
        'line': line,
        'start': now,
        'burst_start': now,
        'seen': now,
        'step_from': now,
        'asked': [],
        'prs': [],
        'workers_said': 0,
        'last_status': '',
        'last_status_at': 0,
        'quiet_since': 0,
        'options': {},
        **extra,
    }
    with lock:
        state['tasks'][key_of(t)] = t
    save()
    return t
