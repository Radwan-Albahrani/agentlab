"""Explicit routing: one companion on Slack and Telegram answers only in the app a message came in on."""

import json
import os

from conftest import COMPANION_DIR, SLACK_OWNER, TG_OWNER, join_group, on_slack, on_telegram
from fake_telegram import group, user

from bot import asks, chat, config, publish, state


def telegram_sends(fake):
    return [p for m, p, _ in fake.calls if m.startswith(('send', 'edit', 'createForumTopic'))]


def test_it_runs_both_apps_with_the_first_as_home():
    assert chat.APP_IDS == ('slack', 'telegram') and chat.HOME == 'slack' and chat.APP == 'Slack'
    assert chat.app_of('C123') == chat.app_of('U_OWNER') == 'slack'
    assert chat.app_of('-100777') == chat.app_of(TG_OWNER) == 'telegram' and chat.app_of('') == 'slack'


def test_the_owner_is_known_in_each_app_by_that_apps_id():
    assert config.OWNERS == {'slack': SLACK_OWNER, 'telegram': TG_OWNER}
    assert chat.is_owner(SLACK_OWNER) and chat.is_owner(TG_OWNER) and not chat.is_owner('2002')
    assert chat.owner('C1') == SLACK_OWNER and chat.owner('-100777') == TG_OWNER and chat.owner() == SLACK_OWNER
    assert chat.dm_owner('C1') == 'D_OWNER' and chat.dm_owner('-100777') == TG_OWNER
    assert chat.dm_owner() == 'D_OWNER'  # nothing to go by: the home app


def test_a_task_from_telegram_is_answered_on_telegram_only(apps, agent):
    bot, fake = apps
    on_telegram('please summarise the open invoices')
    [(_, _, prompt)] = agent.started
    assert 'Slack' not in prompt
    [(_, task)] = state.state['tasks'].items()
    assert task['channel'] == TG_OWNER and task['party'] == {'kind': 'owner', 'user': TG_OWNER}
    assert task['audit']['by'] == TG_OWNER
    assert telegram_sends(fake) and not bot.messages and not bot.updates


def test_a_task_from_slack_is_answered_on_slack_only(apps, agent, monkeypatch):
    bot, fake = apps
    monkeypatch.setattr(bot, 'conversations_history', lambda **kw: {'messages': []})
    on_slack(bot, 'C_TECH', '100.1', SLACK_OWNER, '<@BCOMPANION> check the queue', mentioned=True)
    [(_, _, prompt)] = agent.started
    assert 'Telegram' not in prompt
    [(_, task)] = state.state['tasks'].items()
    assert task['channel'] == 'C_TECH' and task['party']['user'] == SLACK_OWNER
    assert bot.messages and all(m['channel'] == 'C_TECH' for m in bot.messages)
    assert not telegram_sends(fake)


def test_a_stranger_is_refused_in_their_app_the_way_that_app_needs(apps, agent):
    bot, fake = apps
    on_telegram('hi', frm=user(2002, 'Mallory'), chat={'id': 2002, 'type': 'private', 'first_name': 'Mallory'})
    [said] = [p for m, p, _ in fake.calls if m == 'sendMessage']
    assert said['chat_id'] == 2002 and 'only take tasks from my owner' in said['text']
    assert not bot.messages and not agent.started
    on_slack(bot, 'C_TECH', '100.2', 'U_SALAH', '<@BCOMPANION> do this', mentioned=True)
    assert f'<@{SLACK_OWNER}>' in bot.messages[-1]['text']  # Slack names the owner, a colleague in the workspace
    assert len([p for m, p, _ in fake.calls if m == 'sendMessage']) == 1


def test_a_telegram_group_task_stays_in_that_group(apps, agent):
    bot, fake = apps
    team = group(-100777, 'Team')
    join_group(team)
    fake.calls.clear()
    on_telegram('@companion_bot what is on the board', chat=team)
    [(_, task)] = state.state['tasks'].items()
    assert task['channel'] == '-100777'
    assert {p.get('chat_id') for p in telegram_sends(fake)} <= {-100777, '-100777'} and not bot.messages


def test_the_heartbeat_lists_each_app_and_its_connection(apps):
    publish.now()
    with open(os.path.join(COMPANION_DIR, 'heartbeat.json')) as f:
        hb = json.load(f)
    assert hb['app'] == 'slack' and hb['apps'] == ['slack', 'telegram']
    assert set(hb['connections']) == {'slack', 'telegram'}


def test_work_from_the_hub_for_a_telegram_group_reaches_the_owner_on_telegram(apps, agent):
    bot, _ = apps
    join_group(group(-100777, 'Team'))
    asks.start({'text': 'Announce the release', 'channel': '-100777'})
    [(_, task)] = state.state['tasks'].items()
    assert task['channel'] == TG_OWNER and task['audit']['by'] == TG_OWNER and not bot.messages
    asks.start({'text': 'Announce it here too', 'channel': 'C_TECH'})
    assert {t['channel'] for t in state.state['tasks'].values()} == {TG_OWNER, 'D_OWNER'}
