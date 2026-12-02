"""The shared companion code running with the WhatsApp transport alone (COMPANION_APPS=whatsapp).

The apps are fixed when bot.chat is first imported, so this package is its own pytest invocation:
  cd companion && COMPANION_APPS=whatsapp python -m pytest -q tests_whatsapp
Events go through bot.whatsapp.handle_event (the webhook's code path after its signature check) into routing and the
real shared modules; only GOWA (tests/fake_gowa.py), T3 and GitHub are faked. Every GOWA request is recorded.
"""

import json
import os
import sys
import tempfile
import time

import pytest

os.environ['COMPANION_APPS'] = 'whatsapp'
os.environ['COMPANION_NAME'] = 'Leafy'
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'tests'))  # fake_gowa, FakeStore

from fake_gowa import SECRET, event, install, payload

ROOT = tempfile.mkdtemp(prefix='companion-wa-test-')
for sub in ('secrets', 'data', 'files', 't3'):
    os.makedirs(os.path.join(ROOT, sub))
for name, value in {
    'whatsapp-gowa.env': f'APP_BASIC_AUTH=companion:{"a" * 32}\nWHATSAPP_WEBHOOK_SECRET={SECRET}\n',
    'agent-key.txt': 'key',
}.items():
    with open(os.path.join(ROOT, 'secrets', name), 'w') as f:
        f.write(value)
os.environ.update(
    COMPANION_SECRETS=f'{ROOT}/secrets',
    COMPANION_DATA=f'{ROOT}/data',
    COMPANION_FILES=f'{ROOT}/files',
    COMPANION_T3=f'{ROOT}/t3',
)

from test_telegram import FakeStore  # noqa: E402

from bot import (  # noqa: E402
    asks,
    chat,
    config,
    jobs,
    machine,
    main,  # noqa: F401  (imports every module that registers a handler)
    outbox,
    publish,
    routing,
    state,
    t3,
    t3db,
    tasks,
)
from bot import whatsapp as wa  # noqa: E402

assert chat.APP_IDS == ('whatsapp',) and not chat.ACTS_AS_OWNER

COMPANION_DIR = os.path.join(ROOT, 'data')


@pytest.fixture(autouse=True)
def gowa(monkeypatch):
    """A fake GOWA with the owner's phone linked, a clean transport and clean bot state."""
    fake = install(monkeypatch, wa, config, FakeStore)
    monkeypatch.setattr(jobs, 'run_later', lambda fn, *args: fn(*args))
    monkeypatch.setattr(config, 'log', lambda *a: None)
    monkeypatch.setattr(t3, 'triage', lambda prompt: {'ok': False, 'error': 'no quick model in tests'})
    for module in (outbox, routing, publish, asks, tasks):
        if hasattr(module, 'log'):
            monkeypatch.setattr(module, 'log', lambda *a: None)
    for k in ('tasks', 'polls', 'drafts'):
        state.state[k].clear()
    state.state['refused'].clear()
    publish._last = 0.0
    set_settings({})
    wa.connect()
    fake.calls.clear()
    fake.store.links.clear()
    yield fake


def set_settings(values):
    """Write settings.json with a bumped mtime so it is re-read at once."""
    path = os.path.join(COMPANION_DIR, 'settings.json')
    with open(path, 'w') as f:
        json.dump(values, f)
    stamp = time.time() + 1000 + len(json.dumps(values))
    os.utime(path, (stamp, stamp))


@pytest.fixture
def agent(monkeypatch):
    """A fake T3: idle chats that record what the bot starts and sends."""
    log = type('T3Log', (), {'started': [], 'sent': []})()
    monkeypatch.setattr(t3, 'agent_up', lambda: True)
    monkeypatch.setattr(t3, 'release', lambda tid: {'ok': True})
    monkeypatch.setattr(t3, 'busy', lambda tid: False)
    monkeypatch.setattr(t3, 'waiting_question', lambda tid: False)
    monkeypatch.setattr(t3, 'has_open_run', lambda tid: False)
    monkeypatch.setattr(t3, 'run_error', lambda tid: '')
    monkeypatch.setattr(t3, 'send', lambda tid, msg: log.sent.append((tid, msg)) or {'ok': True})
    monkeypatch.setattr(
        t3,
        'start_thread',
        lambda project, title, msg, fast=False: (
            log.started.append((project, title, msg)) or f'T_{len(log.started)}',
            '',
        ),
    )
    return log


def snapshot(status, answer=None):
    """t3.snapshot() for a chat whose last turn ended as `status`."""
    msgs = [('m1', t3db.stamp(), answer)] if answer else []
    base = {'running': False, 'last_status': status, 'last_done': t3db.stamp(), 'messages': msgs}
    return lambda tid, since: {**base, 'requests': [], 'workers': [], 'prs': []}


def say(text, chat=None, **extra):
    """The owner writes a message (in their self chat unless `chat`); -> its payload."""
    p = payload(text, **({'chat': chat} if chat else {}), **extra)
    wa.handle_event(event('message', p))
    return p


def hear(p, kind='message'):
    """Any event's payload as the webhook hands it on."""
    wa.handle_event(event(kind, p))


def finish(task, monkeypatch, answer):
    """The agent's turn ends with `answer`: the bot posts it."""
    monkeypatch.setattr(t3, 'snapshot', snapshot('completed', answer))
    task['quiet_since'] = 1
    task['workers_said'] = 0
    tasks.tick(task)


def only_task():
    [(k, t)] = state.state['tasks'].items()
    return k, t


def ended(task, outcome='answered'):
    machine.end_turn(task, outcome)


def agent_sends(task, *items):
    """The agent writes send.json with these items and the outbox takes it."""
    box = os.path.join(outbox.OUTBOX, task['outbox'])
    os.makedirs(box, exist_ok=True)
    with open(os.path.join(box, 'send.json'), 'w') as f:
        json.dump(list(items), f)
    outbox.tick(task)
