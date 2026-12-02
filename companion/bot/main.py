"""Start-up: the chat app's connection (Slack Socket Mode), the main poller and the faster asks poller."""

import os
import threading
import time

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


def poll() -> None:
    while True:
        time.sleep(POLL)
        began = time.monotonic()
        for task in list(state['tasks'].values()):
            with lock:
                guarded(f'outbox {task.get("thread")}', outbox.tick, task)  # must run before tasks.tick
                guarded(f'tick {task.get("thread")}', tasks.tick, task)
        with lock:
            guarded('reviews', reviews.tick)
        guarded('evidence', reviews.prune_tick)
        with lock:
            guarded('polls', polls.tick)
        guarded('docket reviews', docketreviews.tick)  # the owner's agent hands its Docket's PRs over
        guarded('requests', requests.pending_tick)
        guarded('invites', requests.invite_tick)
        with lock:
            guarded('drafts', drafts.tick_due)
        save()
        guarded('publish', publish.tick)
        took = time.monotonic() - began
        if took > SLOW_POLL:  # every answer waits for the poll that sees its turn end
            log(f'slow poll: {took:.1f} s for {len(state["tasks"])} tasks')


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
