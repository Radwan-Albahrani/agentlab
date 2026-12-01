"""A long case, summarized: once a case's thread passes SUMMARY_AT messages, the agent's quick model (t3.triage)
writes what was asked, what was done, where it stands and what waits on the owner, from the thread itself, and every
case gets a title saying what it is about (from its opening; rewritten with each summary). The summary is
written again every SUMMARY_EVERY new messages; both are shown on the hub's case (the task card) and on the case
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


TITLE_FROM = 12  # messages a case's title is written from: its opening, where the ask is


def maybe(task: Task, lines: list[LineRow], where: str) -> None:
    """Write the case's title (once it has none) and its summary (when due) in the background, one job per case at a
    time; a new summary also rewrites the title, since what the case is about can change."""
    summary_due, title_due = due(task, len(lines)), not task.get('headline') and bool(lines)
    if not summary_due and not title_due:
        return
    k = key_of(task)
    with _guard:
        if k in _writing:
            return
        _writing.add(k)
    jobs.run_later(_write, task, transcript(lines), len(lines), where, summary_due)


def _ask(prompt: str) -> str:
    """The quick model's answer, or '' when it couldn't (one call at a time: a backfill must not flood the agent)."""
    with _one:
        res = t3.triage(prompt)
    if not res.get('ok'):
        log('quick model refused:', t3.error_text(res))
    return str(res.get('result') or '').strip() if res.get('ok') else ''


def _write(task: Task, said: list[str], count: int, where: str, summary_due: bool) -> None:
    try:
        changed = False
        if summary_due:
            text = _ask(prompts.case_summary(chat.name(chat.owner(task['channel'])), NAME, where, said))
            if text:
                s: CaseSummary = {'text': text[:2000], 'count': count, 'at': time.time()}
                with lock:
                    task['summary'] = s
                changed = True
        if summary_due or not task.get('headline'):
            title = _ask(prompts.case_title(where, said[:TITLE_FROM])).strip('"\'. \n').split('\n')[0][:90]
            if title:
                with lock:
                    task['headline'] = title
                changed = True
        if changed:
            save()
            machine.shown(task)  # the case head shows it (cases.status)
    finally:
        with _guard:
            _writing.discard(key_of(task))
