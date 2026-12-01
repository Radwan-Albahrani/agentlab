"""What the host, the updater, the companion bridge and the limit resumer ask about this agent's T3 chats, read from its
database with the typed models in t3schema.py. `agent-t3 busy | inflight | worktrees | worktrees-of <thread> | limited`
prints the answer as JSON (the host asks through docker exec)."""

import json
import os
import sys
import time
from collections.abc import Collection, Iterator, Sequence
from contextlib import contextmanager
from datetime import UTC, datetime
from typing import TypedDict

from sqlalchemy import func, select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

import limits
from t3schema import SETTLED, Run, Thread, TurnItem, in_progress, open_db, parent_of

DB = os.path.join(os.path.expanduser('~'), '.t3', 'userdata', 'statev2.sqlite')
USAGE = 'usage: agent-t3 busy | inflight | worktrees | worktrees-of <thread id> | limited'

# JSON answers: busy -> bool; inflight -> [[run id, thread id]];
# worktrees, worktrees-of -> {path: finished at (epoch) | null}; limited -> [Limited]
Answer = bool | list[tuple[str, str]] | dict[str, float | None] | list['Limited'] | None


@contextmanager
def reading(path: str = DB) -> Iterator[Session]:
    """A read-only session on the database; its connection is closed on the way out."""
    engine = open_db(path)
    try:
        with Session(engine) as session:
            yield session
    finally:
        engine.dispose()


def busy(session: Session) -> bool:
    """Any run in progress: no end time and no finished status."""
    return session.scalar(select(Run.run_id).where(in_progress()).limit(1)) is not None


def inflight(session: Session) -> list[tuple[str, str]]:
    """(run id, thread id) of every run without a finished status, ended or not."""
    rows = session.execute(select(Run.run_id, Run.thread_id).where(Run.status.not_in(SETTLED)))
    return [(run_id, thread_id) for run_id, thread_id in rows]


def _epoch(iso: object) -> float:
    return datetime.fromisoformat(iso.replace('Z', '+00:00')).timestamp() if isinstance(iso, str) and iso else 0


class Limited(TypedDict):
    """A chat a usage limit stopped, with nothing run in it since (limited)."""

    thread: str
    title: str
    run: str  # the stopped run: one "continue" per stopped run
    stopped: float  # epoch
    resets_at: float | None  # epoch; None when nothing says


RECENT_S = 24 * 3600  # an older stop is left alone: someone has seen it by now


def limited(session: Session, now: float, recent: float = RECENT_S) -> list[Limited]:
    """Chats whose latest finished run a usage limit stopped (limits.from_run) within `recent`, with no run going
    since (a queued run that never started, which T3 keeps behind a paused turn, does not count), and not archived or
    deleted. Two queries: the runs, then their error items and words."""
    since = datetime.fromtimestamp(now - recent, UTC).strftime('%Y-%m-%dT%H:%M:%S.000Z')
    rn = func.row_number().over(partition_by=Run.thread_id, order_by=Run.completed_at.desc()).label('rn')
    last = select(Run.run_id, Run.thread_id, Run.status, Run.completed_at, rn).where(Run.completed_at.is_not(None))
    ranked = last.subquery()
    going = select(Run.thread_id).where(in_progress(), Run.status != 'queued')
    rows = session.execute(
        select(ranked.c.run_id, ranked.c.thread_id, ranked.c.status, ranked.c.completed_at, Thread.title)
        .join(Thread, Thread.thread_id == ranked.c.thread_id)
        .where(
            ranked.c.rn == 1,
            ranked.c.status.in_(('failed', 'completed')),
            ranked.c.completed_at >= since,
            ranked.c.thread_id.not_in(going),
            Thread.deleted_at.is_(None),
            Thread.payload['archivedAt'].as_string().is_(None),
        )
    ).all()
    if not rows:
        return []
    runs = {run: (thread, status, done, title or '') for run, thread, status, done, title in rows}
    errors: dict[str, str] = {}
    said: dict[str, list[str]] = {run: [] for run in runs}
    run_of = TurnItem.payload['runId'].as_string()
    for run, typ, payload in session.execute(
        select(run_of, TurnItem.type, TurnItem.payload)
        .where(
            TurnItem.thread_id.in_({thread for thread, _, _, _ in runs.values()}),
            TurnItem.type.in_(('error', 'assistant_message')),
            run_of.in_(runs),
        )
        .order_by(TurnItem.ordinal)
    ):
        if typ == 'error':
            errors[run] = json.dumps(payload)
        else:
            said[run].append(str((payload or {}).get('text') or ''))
    out: list[Limited] = []
    for run, (thread, status, done, title) in runs.items():
        stopped = _epoch(done)
        hit, resets = limits.from_run(errors.get(run, '') if status == 'failed' else '', said[run], stopped)
        if hit:
            out.append({'thread': thread, 'title': title, 'run': run, 'stopped': stopped, 'resets_at': resets})
    return out


PAUSED_S = 7 * 24 * 3600  # a chat a usage limit stopped this recently still has work to go back to (a weekly limit)


def worktrees(session: Session, paused: Collection[str] = ()) -> dict[str, float | None]:
    """Per worktree path its chats use: when the last of them finished, or None while one is still live. A path
    goes from finished (the latest end wins) to live and stays live: one live chat keeps the worktree. `paused`: chats
    a usage limit stopped (limited), live too: their last run ended, but they go on after the reset."""
    turns = session.execute(
        select(Run.thread_id, func.max(Run.completed_at), func.count().filter(Run.completed_at.is_(None))).group_by(
            Run.thread_id
        )
    )
    running: set[str] = set()
    last_turn: dict[str, str | None] = {}
    for thread_id, last, unfinished in turns:
        last_turn[thread_id] = last
        if unfinished:
            running.add(thread_id)
    done_since: dict[str, float | None] = {}
    for thread_id, payload, deleted in session.execute(select(Thread.thread_id, Thread.payload, Thread.deleted_at)):
        d = payload or {}
        wt = d.get('worktreePath')
        if not wt:
            continue
        settled, unsettled = _epoch(d.get('settledAt')), _epoch(d.get('unsettledAt'))
        # chats T3 never settles (delegate_task children) count from their last finished turn
        ended = (
            _epoch(deleted or d.get('deletedAt'))
            or _epoch(d.get('archivedAt'))
            or (settled if settled > unsettled else 0)
            or (_epoch(last_turn.get(thread_id) or d.get('updatedAt')) if not settled and not unsettled else 0)
        )
        before = done_since.get(wt, 0.0)
        if thread_id in running or thread_id in paused or not ended:
            done_since[wt] = None
        elif before is not None:
            done_since[wt] = max(before, ended)
    return done_since


def chat_worktrees(session: Session, thread: str) -> dict[str, float | None]:
    """worktrees(), only for the worktrees a chat and its workers (at any depth) use."""
    chats, new = {thread}, {thread}
    while new:
        new = set(session.scalars(select(Thread.thread_id).where(parent_of(Thread).in_(new)))) - chats
        chats |= new
    paths = {
        (p or {}).get('worktreePath')
        for p in session.scalars(select(Thread.payload).where(Thread.thread_id.in_(chats)))
    }
    return {wt: since for wt, since in worktrees(session, _paused(session)).items() if wt in paths}


def _paused(session: Session) -> set[str]:
    """The chats a usage limit stopped within PAUSED_S."""
    return {x['thread'] for x in limited(session, time.time(), PAUSED_S)}


def answer(question: str, path: str = DB, thread: str = '') -> Answer:
    """The answer to one question; no database yet means no chats (worktrees: None, nothing known)."""
    if not os.path.exists(path):
        return False if question == 'busy' else [] if question in ('inflight', 'limited') else None
    with reading(path) as session:
        if question == 'busy':
            return busy(session)
        if question == 'inflight':
            return inflight(session)
        if question == 'limited':
            return limited(session, time.time())
        if question == 'worktrees-of':
            return chat_worktrees(session, thread)
        return worktrees(session, _paused(session))


def main(argv: Sequence[str]) -> int:
    question, *rest = argv or ['']
    known = ('busy', 'inflight', 'worktrees', 'worktrees-of', 'limited')
    if question not in known or len(rest) != (question == 'worktrees-of'):
        print(USAGE, file=sys.stderr)
        return 2
    try:
        got = answer(question, DB, *rest)
    except SQLAlchemyError as e:
        print(f'agent-t3: {e}', file=sys.stderr)
        return 1
    print(json.dumps(got))
    return 0
