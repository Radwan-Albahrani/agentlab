"""Starts chats a usage limit stopped, once the limit has reset, by saying "continue" (T3's own resume needs the
provider to give the reset time, and an account pool's, TeamClaude's "Quota resets in 2h 37m", reaches T3 only as the
chat's text). Which chats and when: `agent-t3 limited` (t3state.py). Every agent, every chat (the owner's, a
companion's, a review's, a worker's), with or without a companion.

One nudge per stopped run, with an explicit state (MOVES):
  scheduled  due a minute after the limit resets (an hour after the stop when nothing says when)
             -> sent     "continue" reached the chat
             -> failed   T3 refused it
             -> dropped  the chat was started again some other way (or archived) before it was due
  failed     -> scheduled  tried again on the next pass
             -> gave_up    after MAX_TRIES
             -> dropped
  sent, dropped, gave_up  final; kept KEEP_S for the hub to show
A chat that hits the limit again stops a new run, which gets a nudge of its own. The hub lists them (GET
/api/nudges) and can make a scheduled one due at once (POST /api/nudges/now)."""

import json
import os
import subprocess
import threading
import time

import t3tools
from util import HOME

CHECK_EVERY_S = 60
AFTER_RESET_S = 60  # a minute's leeway: the pool's minutes are rounded
UNKNOWN_S = 3600  # nothing says when it resets: an hour after the stop
MAX_TRIES = 5
KEEP_S = 3 * 86400
NUDGES = os.path.join(HOME, '.local', 'state', 'agent', 'nudges.json')  # stopped run -> its nudge

MOVES = {
    'scheduled': ('sent', 'failed', 'dropped'),
    'failed': ('scheduled', 'gave_up', 'dropped'),
    'sent': (),
    'dropped': (),
    'gave_up': (),
}
OPEN = ('scheduled', 'failed')
# What a stopped chat is told: a bare "continue" let a lead read its helpers' limit errors as failures and redo their
# work alone.
NUDGE = (
    'Continue: the usage limit that stopped this chat has reset (agentlab restarts chats a limit stopped). Nothing '
    'failed: this chat and every helper it started (subagents, T3 child threads, delegated tasks) stopped only because '
    'of the limit. Pick up exactly where you left off. Before anything else, check each helper you started: T3 child '
    'threads are told to continue too, so wait for their reports as planned; start again, with the same brief, any '
    "subagent whose run ended on the limit error. Do not take a helper's work over yourself or treat it as failed "
    'because of that error.'
)
_lock = threading.Lock()  # the loop and the hub's "Nudge now" share the record


class IllegalMoveError(Exception):
    pass


def move(n, state, now, note=''):
    """Move a nudge along MOVES; anything else raises."""
    if state not in MOVES[n['state']]:
        raise IllegalMoveError(f'nudge {n["run"]}: {n["state"]} -> {state}')
    n.update({'state': state, 'at': now, 'note': note})


def scheduled(s, now):
    """A new nudge for a stopped run (an `agent-t3 limited` entry)."""
    due = (s['resets_at'] or s['stopped'] + UNKNOWN_S) + AFTER_RESET_S
    return {
        'run': s['run'],
        'thread': s['thread'],
        'title': s.get('title') or '',
        'stopped': s['stopped'],
        'resets_at': s['resets_at'],
        'due': due,
        'state': 'scheduled',
        'at': now,
        'tries': 0,
        'note': '',
        'by': 'schedule',
    }


def plan(stopped, nudges, now):
    """Bring the record in line with the chats a limit stops now: a new stopped run is scheduled; an open nudge whose
    chat is no longer stopped is dropped."""
    live = {s['run'] for s in stopped}
    for s in stopped:
        nudges.setdefault(s['run'], scheduled(s, now))
    for run, n in nudges.items():
        if n['state'] in OPEN and run not in live:
            move(n, 'dropped', now, 'started again before it was due')


def tick(now=None, ask=None, send=None):
    """One pass -> the threads it said "continue" to."""
    now = now or time.time()
    stopped = (ask or _limited)()
    if stopped is None:  # T3 could not say: change nothing
        return []
    with _lock:
        nudges = _load(now)
        plan(stopped, nudges, now)
        said = _send_due(nudges, now, send or _continue)
        _save(nudges)
    return said


def nudge_now(run, now=None, send=None):
    """The hub's "Nudge now": an open nudge is due at once and sent -> (ok, error)."""
    now = now or time.time()
    with _lock:
        nudges = _load(now)
        n = nudges.get(run)
        if not n or n['state'] not in OPEN:
            return False, 'nothing is waiting to be nudged there'
        if n['state'] == 'failed':
            move(n, 'scheduled', now, 'nudged from the hub')
        n.update({'due': now, 'by': 'hub'})
        _send_due({run: n}, now, send or _continue)
        nudges[run] = n
        _save(nudges)
    return (True, '') if n['state'] == 'sent' else (False, n['note'] or "T3 didn't take it")


def listing(now=None):
    """Every nudge kept, newest stop first, for the hub."""
    with _lock:
        return sorted(_load(now or time.time()).values(), key=lambda n: -n['stopped'])


def loop():
    while True:
        try:
            tick()
        except Exception as e:  # keep going: the next pass may work
            print(f'resumer: {type(e).__name__}: {e}', flush=True)
        time.sleep(CHECK_EVERY_S)


def _send_due(nudges, now, send):
    said = []
    for n in nudges.values():
        if n['state'] == 'failed':
            if n['tries'] >= MAX_TRIES:
                move(n, 'gave_up', now, n['note'])
                continue
            move(n, 'scheduled', now, n['note'])
        if n['state'] != 'scheduled' or now < n['due']:
            continue
        ok, detail = send(n['thread'])
        n['tries'] += 1
        if ok:
            move(n, 'sent', now)
            said.append(n['thread'])
        else:
            move(n, 'failed', now, detail[:200] or "T3 didn't take it")
        print(f'resumer: {n["thread"]} {n["state"]}{": " + n["note"] if n["note"] else ""}', flush=True)
    return said


def _limited():
    try:
        p = subprocess.run(['agent-t3', 'limited'], capture_output=True, text=True, timeout=120, check=False)
        got = json.loads(p.stdout) if p.returncode == 0 else None
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    return got if isinstance(got, list) else None


def _continue(thread):
    """`t3 thread send` of NUDGE: an idle chat starts at once (a queued run T3 keeps behind the paused turn does not
    block it)."""
    try:
        p = subprocess.run(
            [t3tools.binary(), 'thread', 'send', '--json', thread, '-'],
            input=NUDGE,
            capture_output=True,
            text=True,
            timeout=90,
            cwd='/workspace',
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as e:
        return False, f'{type(e).__name__}: {e}'
    return p.returncode == 0, (p.stderr or p.stdout).strip()[-300:]


def _load(now):
    """The record, without final nudges older than KEEP_S."""
    try:
        with open(NUDGES) as f:
            got = json.load(f)
    except (OSError, ValueError):
        return {}
    if not isinstance(got, dict):
        return {}
    return {run: n for run, n in got.items() if n['state'] in OPEN or now - n['at'] < KEEP_S}


def _save(nudges):
    os.makedirs(os.path.dirname(NUDGES), exist_ok=True)
    tmp = NUDGES + '.tmp'
    with open(tmp, 'w') as f:
        json.dump(nudges, f)
    os.replace(tmp, NUDGES)
