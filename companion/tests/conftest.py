"""Fake secrets and data folder (set before importing bot: config reads at import), recording Slack, inline jobs.

The bot runs on its Slack transport (bot/slack.py behind bot/chat.py): receive() and click() go in as Slack's events
and button presses do, through the transport."""

import json
import os
import tempfile
import time

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

ROOT = tempfile.mkdtemp(prefix='companion-test-')
OWNER = 'U_OWNER'
ROUTE = {'project': '/workspace/platform', 'by': 'default', 'why': 'nothing named a project'}  # bot/projects.py
for sub in ('secrets', 'data', 'files', 't3'):
    os.makedirs(os.path.join(ROOT, sub))
for name, value in {
    'owner.txt': OWNER,
    'bot-token.txt': 'xoxb-test',
    'app-token.txt': 'xapp-test',
    'user-token.txt': 'xoxp-test',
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

from fake_slack import FakeSlack, FakeUserClient  # noqa: E402

from bot import (  # noqa: E402
    asks,
    cases,
    config,
    decisions,
    drafts,
    errands,
    jobs,
    ledger,
    machine,
    mirror,
    outbox,
    polls,
    posts,
    publish,
    requests,
    routing,
    slack,
    state,
    t3,
    t3db,
    tasks,
)

COMPANION_DIR = os.path.join(ROOT, 'data')
# The product-updates channel the tests post to, as if set on the hub: the setting has no channel by default.
next(f for f in config.SCHEMA if f['key'] == 'publish_channel')['default'] = 'C_UPDATES'


@pytest.fixture(autouse=True)
def fresh_bot(monkeypatch):
    bot, user = FakeSlack(), FakeUserClient()
    monkeypatch.setattr(slack.app, '_client', bot)
    monkeypatch.setattr(slack, 'USER', user)
    monkeypatch.setattr(slack, '_others', {})
    monkeypatch.setattr(slack, '_bot', [])
    monkeypatch.setattr(slack, '_people', {'at': 0.0, 'list': [], 'by_id': {}})
    monkeypatch.setattr(jobs, 'run_later', lambda fn, *args: fn(*args))
    monkeypatch.setattr(t3, 'agent_up', lambda: True)
    monkeypatch.setattr(t3, 'triage', lambda prompt: {'ok': False, 'error': 'no quick model in tests'})
    monkeypatch.setattr(mirror, 'EDIT_SETTLE', 0)  # edits copied at once; test_mirror tests the wait
    bot.released = []  # chats whose worktrees the agent was told to remove
    monkeypatch.setattr(t3, 'release', lambda tid: bot.released.append(tid) or {'ok': True})
    monkeypatch.setattr(config, 'log', lambda *a: None)
    monkeypatch.setattr(slack, '_channels', {'at': 0.0, 'list': []})
    for module in (errands, outbox, requests, routing, publish, drafts, asks, posts, polls, cases, ledger, machine):
        if hasattr(module, 'log'):
            monkeypatch.setattr(module, 'log', lambda *a: None)
    state.state['tasks'].clear()
    state.state['refused'].clear()
    state.state['drafts'].clear()
    state.state['polls'].clear()
    state.state.pop('awaiting_invite', None)
    state.state.pop('inbox', None)
    requests._pending.clear()
    decisions._answers.clear()
    requests._known.clear()
    slack._seen.clear()
    publish._last = 0.0
    set_settings({})
    yield bot


def agent_sends(task, *items, raw=None):
    """The agent writes send.json (these items, or `raw` as the whole file) and the outbox takes it."""
    box = os.path.join(outbox.OUTBOX, task['outbox'])
    os.makedirs(box, exist_ok=True)
    with open(os.path.join(box, 'send.json'), 'w') as f:
        json.dump(raw if raw is not None else list(items), f)
    outbox.tick(task)
    return box


def receipts(box):
    """What the agent reads back: outbox/<task>/receipts.json."""
    with open(os.path.join(box, 'receipts.json')) as f:
        return json.load(f)


def receive(event, mentioned=False):
    """A Slack message event as the bot receives it: noticed (on_change), dropped, de-duplicated and normalised by the
    transport, then routed."""
    slack._incoming(routing.route, event, mentioned)


def press(body):
    """A Slack button press (a block_actions payload) through the handler chat.on_action registered for it."""
    name = body['actions'][0]['action_id']
    for matcher, handler in slack._actions:
        if matcher == name or (not isinstance(matcher, str) and matcher.fullmatch(name)):
            handler(slack.action(body))
            return
    raise KeyError(name)


def click(bot, action_id, user=OWNER, nth=-1):
    """Press `action_id` on the nth message carrying it (default: the latest), as Slack would; -> that card's ts."""
    found = [
        (i, e)
        for i, m in enumerate(bot.messages)
        for b in m.get('blocks') or []
        if b.get('type') == 'actions'
        for e in b['elements']
        if e['action_id'] == action_id
    ]
    i, e = found[nth]
    ts = f'{i + 1}.0'  # FakeSlack's ts for message i
    body = {
        'user': {'id': user},
        'actions': [{'action_id': action_id, 'value': e.get('value') or ''}],
        'channel': {'id': bot.messages[i]['channel']},
        'message': {'ts': ts},
    }
    press(body)
    return ts


def ended(task, outcome='answered'):
    """End the turn under way, as a finished chat would."""
    machine.end_turn(task, outcome)


def set_settings(values):
    """Write settings.json with a bumped mtime so it is re-read at once."""
    path = os.path.join(COMPANION_DIR, 'settings.json')
    with open(path, 'w') as f:
        json.dump(values, f)
    stamp = time.time() + 1000 + len(json.dumps(values))
    os.utime(path, (stamp, stamp))


@pytest.fixture
def t3_quiet(monkeypatch):
    """Idle fake T3; tests override what they need."""
    monkeypatch.setattr(t3, 'busy', lambda tid: False)
    monkeypatch.setattr(t3, 'waiting_question', lambda tid: False)
    monkeypatch.setattr(t3, 'has_open_run', lambda tid: False)
    monkeypatch.setattr(t3, 'run_error', lambda tid: '')
    monkeypatch.setattr(t3, 'send', lambda tid, msg: {'ok': True})
    monkeypatch.setattr(t3, 'start_thread', lambda project, title, message, fast=False: ('T_NEW', ''))
    return t3


@pytest.fixture
def t3_rows(tmp_path, monkeypatch):
    """T3's database as the companion reads it (bot/t3db.py), empty: a session to add rows with."""
    engine = create_engine(f'sqlite:///{tmp_path}/statev2.sqlite')
    t3db.Base.metadata.create_all(engine)
    monkeypatch.setattr(t3db, 'engine', lambda: engine)
    with Session(engine) as s:
        yield s


@pytest.fixture
def errand(monkeypatch):
    """An errand for Salah waiting on the agent's turn: (task, its outbox, the follow-ups the owner's answers sent)."""
    box = os.path.join(outbox.OUTBOX, 'req-1')
    os.makedirs(box, exist_ok=True)
    for name in os.listdir(box):
        os.remove(os.path.join(box, name))
    with open(os.path.join(box, 'inv.pdf'), 'wb') as f:
        f.write(b'%PDF-1.4')
    followed = []
    monkeypatch.setattr(tasks, 'follow_up', lambda task, msg, files, ts, *rest: followed.append(msg))
    t = state.new_task(
        'D_OWNER',
        '50.1',
        'T1',
        'Salah: invoices',
        'req-1',
        '50.1',
        None,
        ROUTE,
        party=machine.party_of(requester='U_SALAH'),
        source_ch='D_SAM',
        source_im=True,
        source_thread=None,
    )
    machine.open_case(t, 'errand', private={'ch': 'D_OWNER', 'ts': '50.1'})
    machine.begin_turn(t, 'colleague', 'thread')
    return t, box, followed


def to_salah(text, **more):
    return {'type': 'message', 'to': 'Salah', 'text': text, **more}
