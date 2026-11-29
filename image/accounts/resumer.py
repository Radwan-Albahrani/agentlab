"""Starts chats a usage limit stopped, once the limit has reset, by saying "continue" (T3's own resume needs the
provider to give the reset time, and an account pool's, TeamClaude's "Quota resets in 2h 37m", reaches T3 only as the
chat's text). Which chats and when: `agent-t3 limited` (t3state.py). One "continue" per stopped run; a chat that hits
the limit again stops a new run, which gets its own. Every agent, every chat, with or without a companion."""

import json
import os
import subprocess
import time

import t3tools
from util import HOME

CHECK_EVERY_S = 60
AFTER_RESET_S = 90  # the pool's minutes are rounded
UNKNOWN_S = 3600  # nothing says when it resets: try hourly
KEEP_S = 3 * 86400
DONE = os.path.join(HOME, '.local', 'state', 'agent', 'limit-resumes.json')  # stopped run -> when it was nudged


def due(stopped, done, now):
    """The stopped chats to say "continue" to now: their reset has passed and their run was not nudged yet."""
    return [
        s
        for s in stopped
        if s['run'] not in done and now >= (s['resets_at'] or s['stopped'] + UNKNOWN_S) + AFTER_RESET_S
    ]


def tick(now=None, ask=None, send=None):
    """One pass -> the threads it nudged."""
    now = now or time.time()
    stopped = (ask or _limited)()
    if stopped is None:
        return []
    done = {run: at for run, at in _load().items() if now - at < KEEP_S}
    nudged = []
    for s in due(stopped, done, now):
        ok, detail = (send or _continue)(s['thread'])
        print(f'resumer: {s["thread"]} {"said continue" if ok else "could not say continue: " + detail}', flush=True)
        if ok:
            done[s['run']] = now
            nudged.append(s['thread'])
    _save(done)
    return nudged


def loop():
    while True:
        try:
            tick()
        except Exception as e:  # keep going: the next pass may work
            print(f'resumer: {type(e).__name__}: {e}', flush=True)
        time.sleep(CHECK_EVERY_S)


def _limited():
    try:
        p = subprocess.run(['agent-t3', 'limited'], capture_output=True, text=True, timeout=120, check=False)
        got = json.loads(p.stdout) if p.returncode == 0 else None
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    return got if isinstance(got, list) else None


def _continue(thread):
    """`t3 thread send`: an idle chat starts at once (a queued run T3 keeps behind the paused turn does not block it)."""
    try:
        p = subprocess.run(
            [t3tools.binary(), 'thread', 'send', '--json', thread, '-'],
            input='continue',
            capture_output=True,
            text=True,
            timeout=90,
            cwd='/workspace',
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as e:
        return False, f'{type(e).__name__}: {e}'
    return p.returncode == 0, (p.stderr or p.stdout).strip()[-300:]


def _load():
    try:
        with open(DONE) as f:
            got = json.load(f)
        return got if isinstance(got, dict) else {}
    except (OSError, ValueError):
        return {}


def _save(done):
    os.makedirs(os.path.dirname(DONE), exist_ok=True)
    tmp = DONE + '.tmp'
    with open(tmp, 'w') as f:
        json.dump(done, f)
    os.replace(tmp, DONE)
