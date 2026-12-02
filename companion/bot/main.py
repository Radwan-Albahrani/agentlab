"""Start-up: the chat app's connection (Slack Socket Mode), the main poller and the faster asks poller."""

import os
import threading
import time
from collections.abc import Callable
from contextlib import nullcontext

from . import (  # noqa: F401  (routing registers the handlers)
    asks,
    chat,
    docketreviews,
    drafts,
    machine,
    mirror,
    outbox,
    polls,
    publish,
    requests,
    reviews,
    routing,
    tasks,
)
from .config import AGENT, ASKS_POLL, BRIDGE, COMP, DATA, FILES, NAME, OWNER, POLL, SLOW_POLL, log, mode
from .jobs import guarded
from .state import lock, save, state


class Pass:
    """One poll pass's clock: seconds per step (the tasks' steps summed), the waits for the state lock, the slowest
    task, so a slow pass says where its time went."""

    def __init__(self) -> None:
        self.took: dict[str, float] = {}
        self.tasks = 0
        self.slowest = ('', 0.0)

    def step[*Ts](
        self, name: str, fn: Callable[[*Ts], object], *args: *Ts, locked: bool = False, label: str = ''
    ) -> float:
        """guarded(label or name, fn, *args), under the state lock if locked; -> the seconds fn took."""
        began = time.monotonic()
        with lock if locked else nullcontext():
            ran = time.monotonic()
            guarded(label or name, fn, *args)
        took = time.monotonic() - ran
        self._add('lock wait', ran - began)
        self._add(name, took)
        return took

    def task(self, k: str, took: float) -> None:
        self.tasks += 1
        if took > self.slowest[1]:
            self.slowest = (k, took)

    def summary(self) -> str:
        """The steps of a tenth of a second or more, slowest first."""
        steps = sorted(((t, n) for n, t in self.took.items() if t >= 0.1), reverse=True)
        k, worst = self.slowest
        return ', '.join(
            f'{n} {t:.1f} s' + (f' (slowest {k}: {worst:.1f} s)' if n == 'tasks' else '') for t, n in steps
        )

    def _add(self, name: str, took: float) -> None:
        self.took[name] = self.took.get(name, 0.0) + took


def poll_once() -> Pass:
    """One pass: each followed task's outbox and turn (tasks.followed), then reviews, polls, asks, drafts; saved and
    published. What waits on GitHub or T3 for seconds (a review's start) runs on a thread of its own."""
    p = Pass()
    now = time.time()
    for k, task in list(state['tasks'].items()):
        if not tasks.followed(task, now):
            continue
        took = p.step('tasks', outbox.tick, task, locked=True, label=f'outbox {task.get("thread")}')  # before tick
        took += p.step('tasks', tasks.tick, task, locked=True, label=f'tick {task.get("thread")}')
        p.task(k, took)
    p.step('reviews', reviews.tick, locked=True)
    p.step('evidence', reviews.prune_tick)
    p.step('polls', polls.tick, locked=True)
    p.step('docket reviews', docketreviews.tick)  # the owner's agent hands its Docket's PRs over
    p.step('requests', requests.pending_tick)
    p.step('invites', requests.invite_tick)
    p.step('drafts', drafts.tick_due, locked=True)
    p.step('save', save)
    p.step('publish', publish.tick)
    return p


def poll() -> None:
    while True:
        time.sleep(POLL)
        began = time.monotonic()
        p = poll_once()
        took = time.monotonic() - began
        if took > SLOW_POLL:  # every answer waits for the poll that sees its turn end
            log(f'slow poll: {took:.1f} s for {p.tasks} of {len(state["tasks"])} tasks: {p.summary()}')


def watch_asks() -> None:
    while True:
        time.sleep(ASKS_POLL)
        guarded('asks', asks.tick)


def watch_pulls() -> None:
    """Keep the open PRs fresh on their own, so the hub's list never waits on GitHub (the hub's Refresh still asks)."""
    while True:
        guarded('pull requests', asks.refresh_pulls)
        time.sleep(reviews.PULLS_EVERY)


def watch_mirrors() -> None:
    """Publish every case's conversation for the hub once, then re-sync live cases' copy threads, for any change the
    chat app's events missed (mirror.py)."""
    guarded('case conversations', mirror.backfill)
    while True:
        time.sleep(mirror.SWEEP_EVERY)
        guarded('mirrors', mirror.sweep)


def _check_setup() -> None:
    """Say on the hub what the chat app's setup lacks (Slack: scopes its manifest asks for): messages go unseen."""
    for problem, fix in chat.check_setup():
        COMP.event('failed', problem, detail=fix, ok=False)


def run() -> None:
    for d in (DATA, FILES, drafts.DRAFTS, outbox.OUTBOX):
        os.makedirs(d, exist_ok=True)
    machine.prepare_all(list(state['tasks'].values()))
    log(f'{NAME} for {AGENT}: owner {OWNER}, bridge {BRIDGE}, {len(state["tasks"])} known threads, mode {mode()}')
    chat.connect()  # verifies the bot token
    COMP.event('live', f'{NAME} started', detail=f'mode: {mode()}')
    _check_setup()
    threading.Thread(target=poll, daemon=True).start()
    threading.Thread(target=watch_asks, daemon=True).start()
    threading.Thread(target=watch_pulls, daemon=True).start()
    threading.Thread(target=watch_mirrors, daemon=True).start()
    chat.serve()
