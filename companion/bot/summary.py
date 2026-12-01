"""A long case, summarized: once a case's thread passes SUMMARY_AT messages, the agent's quick model (t3.triage)
writes what was asked, what was done, where it stands and what waits on the owner, from the thread itself. It is
written again every SUMMARY_EVERY new messages, and shown on the hub's case (the task card's `summary`) and on the case
head in the owner's DM (cases.status, through machine.shown)."""

import threading
import time

from tables import LineRow

from . import chat, jobs, machine, prompts, t3
from .config import NAME, log
from .shapes import CaseSummary, Task
from .state import key_of, lock, save
from .when import say

SUMMARY_AT = 25  # messages in the thread before a summary is worth it
SUMMARY_EVERY = 15  # new messages before it is written again
MAX_CHARS = 24_000  # of transcript sent: the first message (the ask), then the newest that fit

_writing: set[str] = set()
_guard = threading.Lock()
_one = threading.Semaphore(1)  # one summary at a time: a backfill of many long cases must not flood the agent


def due(task: Task, count: int) -> bool:
    """Does the case need a (new) summary at this many messages?"""
    s = task.get('summary')
    return count >= SUMMARY_AT and (s is None or count - s['count'] >= SUMMARY_EVERY)


def _said(r: LineRow) -> str:
    d = r['data']
    files = f' (files: {", ".join(d["files"])})' if d['files'] else ''
    return f'{d["who"]} ({say(r["at"], "stamp")}): {d["text"]}{files}'


def transcript(lines: list[LineRow]) -> list[str]:
    """'Name (HH:MM): words' per message, oldest first: the first one always, then the newest that fit MAX_CHARS."""
    said = [_said(r) for r in sorted(lines, key=lambda r: r['at']) if r['data']['state'] != 'deleted']
    if not said:
        return []
    kept, room = [], MAX_CHARS - len(said[0])
    for line in reversed(said[1:]):
        if len(line) > room:
            break
        kept.append(line)
        room -= len(line)
    skipped = len(said) - 1 - len(kept)
    return [said[0], *([f'({skipped} earlier messages left out)'] if skipped else []), *reversed(kept)]


def maybe(task: Task, lines: list[LineRow], where: str) -> None:
    """Write the case's summary in the background when it is due (one at a time per case)."""
    if not due(task, len(lines)):
        return
    k = key_of(task)
    with _guard:
        if k in _writing:
            return
        _writing.add(k)
    jobs.run_later(_write, task, transcript(lines), len(lines), where)


def _write(task: Task, said: list[str], count: int, where: str) -> None:

    try:
        with _one:
            res = t3.triage(prompts.case_summary(chat.name(chat.owner(task['channel'])), NAME, where, said))
        text = str(res.get('result') or '').strip() if res.get('ok') else ''
        if not text:
            log('case summary not written', key_of(task), t3.error_text(res))
            return
        s: CaseSummary = {'text': text[:2000], 'count': count, 'at': time.time()}
        with lock:
            task['summary'] = s
        save()
        machine.shown(task)  # the case head shows it (cases.status)
    finally:
        with _guard:
            _writing.discard(key_of(task))
