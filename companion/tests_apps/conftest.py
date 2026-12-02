"""One companion on Slack, Telegram and WhatsApp at once (COMPANION_APPS=slack,telegram,whatsapp): its own pytest
invocation, since the apps are fixed when bot.chat is first imported:
  cd companion && COMPANION_APPS=slack,telegram,whatsapp python -m pytest -q tests_apps

Slack is faked at its client (tests/fake_slack.py), Telegram at its Bot API (tests/fake_telegram.py), WhatsApp at its
GOWA bridge (tests/fake_gowa.py, the owner's phone linked), T3 at its calls."""

import json
import os
import sys
import tempfile
import time

import pytest

os.environ['COMPANION_APPS'] = 'slack,telegram,whatsapp'
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'tests'))  # the fakes

from fake_gowa import SECRET, event, install, payload
from fake_slack import OWNER as SLACK_OWNER
from fake_slack import FakeSlack, FakeUserClient

TG_OWNER = '1001'  # fake_telegram.OWNER_ID (it imports bot, so it waits for the secrets below)
ROOT = tempfile.mkdtemp(prefix='companion-apps-test-')
for sub in ('secrets', 'data', 'files', 't3'):
    os.makedirs(os.path.join(ROOT, sub))
for name, value in {
    'owner.txt': SLACK_OWNER,
    'bot-token.txt': 'xoxb-test',
    'app-token.txt': 'xapp-test',
    'user-token.txt': 'xoxp-test',
    'telegram-owner.txt': TG_OWNER,
    'telegram-bot-token.txt': '123:TEST-TOKEN',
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

from fake_telegram import OWNER_ID, FakeTelegram, message  # noqa: E402
from test_telegram import FakeStore  # noqa: E402

from bot import config, jobs, main, publish, routing, slack, state, t3  # noqa: E402, F401  (main: every handler)
from bot import telegram as tg  # noqa: E402
from bot import whatsapp as wa  # noqa: E402

assert str(OWNER_ID) == TG_OWNER

COMPANION_DIR = os.path.join(ROOT, 'data')


@pytest.fixture(autouse=True)
def apps(monkeypatch, tmp_path):
    """Both apps faked and clean; -> (the fake Slack bot client, the fake Bot API)."""
    bot, fake = FakeSlack(), FakeTelegram()
    monkeypatch.setattr(slack.app, '_client', bot)
    monkeypatch.setattr(t3, 'triage', lambda prompt: {'ok': False, 'error': 'no quick model in tests'})
    monkeypatch.setattr(slack, 'USER', FakeUserClient())
    monkeypatch.setattr(slack, '_others', {})
    monkeypatch.setattr(slack, '_bot', [])
    monkeypatch.setattr(slack, '_people', {'at': 0.0, 'list': [], 'by_id': {}})
    monkeypatch.setattr(slack, '_channels', {'at': 0.0, 'list': []})
    fake.store = FakeStore()
    monkeypatch.setattr(tg, 'call', fake)
    monkeypatch.setattr(tg, 'COMP', fake.store)
    monkeypatch.setattr(tg, 'FILES', str(tmp_path / 'tg-files'))
    monkeypatch.setattr(tg, 'GROUP_WAIT', 0)
    monkeypatch.setattr(tg, '_sleep', lambda s: None)
    for name in ('_me', '_logs', '_index', '_kinds', '_origin', '_people', '_chats', '_values', '_groups', '_saved'):
        monkeypatch.setattr(tg, name, {})
    monkeypatch.setattr(tg, '_state', {'offset': 0})
    for name in ('_cbs', '_tagged', '_workspace'):
        monkeypatch.setattr(tg, name, [])
    for name in ('_mine', '_kept', '_dirty', '_gone'):
        monkeypatch.setattr(tg, name, set())
    monkeypatch.setattr(tg, '_flushed', [0.0])
    monkeypatch.setattr(tg, '_last_ok', [0.0])
    monkeypatch.setattr(tg, '_loaded', [True])
    monkeypatch.setattr(jobs, 'run_later', lambda fn, *args: fn(*args))
    monkeypatch.setattr(config, 'log', lambda *a: None)
    monkeypatch.setattr(tg, 'log', lambda *a: None)
    for k in ('tasks', 'polls', 'drafts'):
        state.state[k].clear()
    state.state['refused'].clear()
    state.state.pop('inbox', None)
    publish._last = 0.0
    set_settings({})
    tg.connect()
    fake.calls.clear()
    return bot, fake


@pytest.fixture(autouse=True)
def gowa(monkeypatch):
    """WhatsApp's bridge faked, the owner's phone linked."""
    fake = install(monkeypatch, wa, config, FakeStore)
    wa.connect()
    fake.calls.clear()
    return fake


@pytest.fixture
def agent(monkeypatch):
    """A fake T3 recording the chats the bot starts."""
    log = type('T3Log', (), {'started': []})()
    monkeypatch.setattr(t3, 'agent_up', lambda: True)
    monkeypatch.setattr(t3, 'busy', lambda tid: False)
    monkeypatch.setattr(t3, 'waiting_question', lambda tid: False)
    monkeypatch.setattr(t3, 'has_open_run', lambda tid: False)
    monkeypatch.setattr(t3, 'run_error', lambda tid: '')
    monkeypatch.setattr(t3, 'send', lambda tid, msg: {'ok': True})
    monkeypatch.setattr(
        t3,
        'start_thread',
        lambda project, title, msg, fast=False: (
            log.started.append((project, title, msg)) or f'T_{len(log.started)}',
            '',
        ),
    )
    return log


def set_settings(values):
    """Write settings.json with a bumped mtime so it is re-read at once."""
    path = os.path.join(COMPANION_DIR, 'settings.json')
    with open(path, 'w') as f:
        json.dump(values, f)
    stamp = time.time() + 1000 + len(json.dumps(values))
    os.utime(path, (stamp, stamp))


def on_slack(bot, channel, ts, user, text, mentioned=False):
    """A Slack message as the bot receives it."""
    slack._incoming(routing.route, bot.say(channel, None, ts, user, text), mentioned)


def on_telegram(text, **where):
    """A Telegram message as the poll loop receives it."""
    tg.handle_update(message(text, **where))


def on_whatsapp(text, **where):
    """A WhatsApp message as GOWA's webhook delivers it (the owner's own, in their self chat unless `chat`)."""
    wa.handle_event(event('message', payload(text, **where)))


def join_group(chat_obj):
    """The owner adds the bot to a Telegram group."""
    tg.handle_update(
        {
            'update_id': 1,
            'my_chat_member': {
                'chat': chat_obj,
                'from': {'id': int(TG_OWNER), 'is_bot': False, 'first_name': 'Sam'},
                'new_chat_member': {'status': 'member'},
            },
        }
    )
