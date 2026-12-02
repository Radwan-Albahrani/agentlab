"""Explicit routing: one companion on Slack, Telegram and WhatsApp answers only in the app a message came in on."""

import json
import os
import time

import pytest
from conftest import COMPANION_DIR, SLACK_OWNER, TG_OWNER, join_group, on_slack, on_telegram, on_whatsapp, set_settings
from fake_gowa import GROUP as WA_GROUP
from fake_gowa import OWNER as WA_OWNER
from fake_telegram import group, user

from bot import asks, cases, chat, config, drafts, inbox, ledger, notices, outbox, publish, routing, slack, state, tasks


def telegram_sends(fake):
    return [p for m, p, _ in fake.calls if m.startswith(('send', 'edit', 'createForumTopic'))]


def test_it_runs_every_app_with_the_first_as_home():
    assert chat.APP_IDS == ('slack', 'telegram', 'whatsapp') and chat.MAIN_APP == 'slack' and chat.APP == 'Slack'
    assert chat.home() == 'slack'  # no home set on the hub
    assert chat.app_of('C123') == chat.app_of('U_OWNER') == 'slack'
    assert chat.app_of('-100777') == chat.app_of(TG_OWNER) == 'telegram' and chat.app_of('') == 'slack'
    assert chat.app_of(WA_OWNER) == chat.app_of(WA_GROUP) == 'whatsapp'


def test_the_owner_is_known_in_each_app_by_that_apps_id():
    assert config.OWNERS == {'slack': SLACK_OWNER, 'telegram': TG_OWNER, 'whatsapp': WA_OWNER}  # the linked account
    assert config.is_owner(SLACK_OWNER) and config.is_owner(TG_OWNER) and not config.is_owner('2002')
    assert config.owner_in('slack') == SLACK_OWNER and config.owner_in('telegram') == TG_OWNER
    assert chat.owner('C1') == SLACK_OWNER and chat.owner('-100777') == TG_OWNER and chat.owner() == SLACK_OWNER
    assert chat.dm_owner('C1') == 'D_OWNER' and chat.dm_owner('-100777') == TG_OWNER
    assert chat.owner(WA_GROUP) == WA_OWNER and chat.dm_owner(WA_GROUP) == WA_OWNER  # their self chat
    assert chat.dm_owner() == 'D_OWNER'  # nothing to go by: the home app


def test_the_hubs_test_message_goes_to_the_owners_dm_on_that_app(apps):
    bot, fake = apps
    with open(os.path.join(config.COMP.asks_dir, f'{time.time_ns()}.json'), 'w') as f:
        json.dump({'type': 'test', 'app': 'telegram', 'at': time.time()}, f)
    asks.tick()
    [sent] = telegram_sends(fake)
    assert str(sent['chat_id']) == TG_OWNER and 'A test from the hub' in json.dumps(sent) and not bot.messages
    notices.test('signal')  # an app it doesn't run: recorded, nothing sent
    assert len(telegram_sends(fake)) == 1 and not bot.messages


def test_a_paused_app_takes_no_send_and_says_why(apps, monkeypatch):
    _, fake = apps
    monkeypatch.setattr(chat, 'PAUSED', frozenset({'telegram'}))
    assert chat.post(TG_OWNER, None, 'hi') is None and chat.last_error() == 'paused'
    assert chat.update(TG_OWNER, '5', 'hi') is False and chat.start_thread(TG_OWNER, 't', 'hi') == (None, None)
    with pytest.raises(chat.RefusedError, match='paused'):
        chat.upload(TG_OWNER, None, [])
    assert not telegram_sends(fake)
    assert chat.post('C1', None, 'hi')  # Slack still works
    assert chat.connected() == chat.connected('slack')  # a paused app doesn't count as disconnected


def test_the_home_the_hub_sets_takes_what_belongs_to_no_conversation(monkeypatch):
    monkeypatch.setattr(config.COMP, '_config', (time.time(), {'home': 'telegram', 'paused': []}))
    assert chat.home() == 'telegram' and chat.dm_owner() == TG_OWNER and chat.owner() == TG_OWNER
    assert chat.dm_owner('C1') == 'D_OWNER'  # a conversation still decides for itself
    monkeypatch.setattr(config.COMP, '_config', (time.time(), {'home': 'signal', 'paused': []}))  # it doesn't run it
    assert chat.home() == 'slack'
    monkeypatch.setattr(config.COMP, '_config', (time.time(), {'home': 'telegram', 'paused': []}))
    monkeypatch.setattr(chat, 'PAUSED', frozenset({'telegram'}))  # the hub refuses this; the bot never uses it
    assert chat.home() == 'slack'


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


def test_a_stranger_is_refused_once_per_person_on_telegram_and_once_per_thread_on_slack(apps, agent):
    bot, fake = apps
    mallory = {'frm': user(2002, 'Mallory'), 'chat': {'id': 2002, 'type': 'private', 'first_name': 'Mallory'}}
    on_telegram('hi', **mallory)
    on_telegram('hello?', **mallory)
    join_group(group(-100777, 'Team'))
    on_telegram('@companion_bot do this', frm=user(2002, 'Mallory'), chat=group(-100777, 'Team'))
    assert len([p for m, p, _ in fake.calls if m == 'sendMessage' and 'only take tasks' in p['text']]) == 1
    on_slack(bot, 'C_TECH', '100.2', 'U_SALAH', '<@BCOMPANION> do this', mentioned=True)
    on_slack(bot, 'C_TECH', '100.3', 'U_SALAH', '<@BCOMPANION> and this', mentioned=True)
    slack._incoming(
        routing.route, bot.say('C_TECH', '100.2', '100.4', 'U_SALAH', '<@BCOMPANION> please?'), True
    )  # in the first thread again
    assert len([m for m in bot.messages if 'I only take tasks from' in m['text']]) == 2


@pytest.mark.parametrize(('who', 'let_through'), [(SLACK_OWNER, True), (TG_OWNER, True), ('2002', False)])
def test_the_owner_presses_owner_buttons_from_either_app(apps, monkeypatch, who, let_through):
    pressed = []
    monkeypatch.setattr(inbox, 'decide', lambda k, approve: pressed.append(('inbox', k)))
    monkeypatch.setattr(drafts, 'finish', lambda k, posting: pressed.append(('draft', k)))
    for action in ('inbox_approve', 'draft_post'):
        (handler,) = [h for m, h in slack._actions if m == action]
        handler({'action': action, 'value': 'k1', 'user': who, 'channel': 'D_OWNER', 'ts': '1.0', 'thread': None})
    assert pressed == ([('inbox', 'k1'), ('draft', 'k1')] if let_through else [])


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
    join_group(group(-100777, 'Team'))
    publish.now()
    with open(os.path.join(COMPANION_DIR, 'heartbeat.json')) as f:
        hb = json.load(f)
    assert hb['app'] == 'slack' and hb['apps'] == ['slack', 'telegram', 'whatsapp']
    assert set(hb['connections']) == {'slack', 'telegram', 'whatsapp'}
    assert {'id': '-100777', 'name': 'Team', 'member': True, 'app': 'telegram'} in hb['channels']  # the hub reads app
    assert all(c['app'] == chat.app_of(c['id']) for c in hb['channels'])


SALAH_DM = 'D_U_SALAH'


@pytest.fixture
def notices_to(monkeypatch):
    """Set where kinds of notice go, as the hub would ({kind: dest}); every app reachable."""
    monkeypatch.setattr(chat, 'reachable', lambda app: True)
    return lambda prefs: monkeypatch.setattr(config, 'notice_prefs', lambda: prefs)


@pytest.fixture
def slack_case(apps, agent, monkeypatch):
    """Salah wrote to the companion in his Slack DM: his task, its case in the owner's Slack DM."""
    bot, _ = apps
    message = {'ts': '60.1', 'user': 'U_SALAH', 'text': 'I fixed them'}
    bot.threads[(SALAH_DM, '60.1')] = [message]
    monkeypatch.setattr(slack, 'thread_messages', lambda ch, tts, trigger, since=None: [slack.thread_message(message)])
    monkeypatch.setattr(tasks, 'history_with', lambda uid, now=None: [])
    tasks.start(SALAH_DM, '60.1', '60.1', 'I fixed them', guest='U_SALAH')
    return state.state['tasks'][state.key(SALAH_DM, '60.1')]


def agent_sends(task, *items):
    box = os.path.join(outbox.OUTBOX, task['outbox'])
    os.makedirs(box, exist_ok=True)
    with open(os.path.join(box, 'send.json'), 'w') as f:
        json.dump(list(items), f)
    outbox.tick(task)


def press(action, value, channel, ts):
    """The owner presses a button: the same handler takes it whichever app the card is in."""
    (handler,) = [h for m, h in slack._actions if m == action]
    handler({'action': action, 'value': value, 'user': TG_OWNER, 'channel': channel, 'ts': ts, 'thread': None})


def test_with_approvals_on_telegram_a_slack_cases_preview_goes_there_and_the_case_stays_on_slack(
    apps, slack_case, notices_to
):
    bot, fake = apps
    notices_to({'approval': 'telegram'})
    t = slack_case
    agent_sends(t, {'type': 'message', 'to': '#random', 'text': 'Release today!'})
    [card] = [p for p in telegram_sends(fake) if 'Release today!' in json.dumps(p)]
    assert str(card['chat_id']) == TG_OWNER and not [m for m in bot.messages if m['text'] == 'Post this?']
    it = next(i for i in ledger.items(t) if i['kind'] == 'message')
    assert it['card']['ch'] == TG_OWNER
    press('post_send', state.key_of(t), TG_OWNER, it['card']['ts'])
    assert any(m['channel'] == 'C_RANDOM' and 'Release today!' in json.dumps(m) for m in bot.messages)
    assert (t['case']['copy']['ch'], t['case']['private']['ch']) == ('D_OWNER', 'D_OWNER')  # the case stays on Slack
    assert 'Message posted' in json.dumps(bot.messages[-1])  # its record line, in the case's private thread


def test_with_questions_on_telegram_the_question_stays_in_the_case_and_a_pointer_reaches_telegram(
    apps, slack_case, notices_to
):
    bot, fake = apps
    notices_to({'question': 'telegram'})
    fake.calls.clear()
    tasks.reply(slack_case, 'Which branch should Salah use?', outcome='asked you')
    private = [m for m in bot.messages if m.get('thread_ts') == slack_case['case']['private']['ts']]
    assert 'Which branch' in json.dumps(private)
    [pointer] = telegram_sends(fake)
    assert str(pointer['chat_id']) == TG_OWNER and 'asked you' in json.dumps(pointer)
    assert 'Which branch' not in json.dumps(pointer)


def test_with_defaults_a_notice_goes_where_the_work_started(apps, slack_case, notices_to):
    _, fake = apps
    notices_to({})
    fake.calls.clear()
    tasks.reply(slack_case, 'Which branch should Salah use?', outcome='asked you')
    assert not telegram_sends(fake)


def test_a_review_batch_a_colleague_asked_for_follows_review(apps, notices_to):
    notices_to({'review': 'telegram'})
    assert notices.place('review', where='C_TECH') == (TG_OWNER, None)
    notices_to({})
    assert notices.place('review', where='C_TECH') == ('D_OWNER', None)


def test_a_rule_beats_the_kinds_preference_and_a_rule_the_policy_refuses_is_left_out(
    apps, slack_case, notices_to, monkeypatch
):
    notices_to({'approval': 'telegram'})
    rules = [
        {'id': 'a', 'position': 0, 'match': {'came_in_on': 'signal'}, 'action': {'do': 'approval'}},  # refused
        {'id': 'b', 'position': 1, 'match': {'by': 'person'}, 'action': {'do': 'notify', 'to': 'home'}},
    ]
    monkeypatch.setattr(config, 'rules', lambda: rules)
    assert notices.place('approval', slack_case) == cases.owner_place(slack_case)  # home is Slack: where it started
    assert [r['id'] for r in notices.rules()] == ['b']


def test_an_approval_rule_makes_even_a_post_in_the_tasks_own_channel_wait(apps, agent, notices_to, monkeypatch):
    bot, _ = apps
    notices_to({})
    rules = [{'id': 'a', 'position': 0, 'match': {'words': ['release']}, 'action': {'do': 'approval'}}]
    monkeypatch.setattr(config, 'rules', lambda: rules)
    monkeypatch.setattr(bot, 'conversations_history', lambda **kw: {'messages': []})
    on_slack(bot, 'C_TECH', '300.1', SLACK_OWNER, '<@BCOMPANION> announce the release', mentioned=True)
    [(_, task)] = state.state['tasks'].items()
    assert task['preview'] is True
    agent_sends(task, {'type': 'message', 'to': '#ask-tech', 'text': 'Release today!'})
    assert [m for m in bot.messages if m['text'] == 'Post this?']


def test_a_post_rule_offers_the_turns_result_to_its_channel_for_the_owners_preview(
    apps, agent, notices_to, monkeypatch
):
    bot, _ = apps
    notices_to({})
    rule = {'id': 'a', 'position': 0, 'match': {'words': ['release']}, 'action': {'do': 'post', 'channel': 'C_RANDOM'}}
    monkeypatch.setattr(config, 'rules', lambda: [rule])
    monkeypatch.setattr(bot, 'conversations_history', lambda **kw: {'messages': []})
    on_slack(bot, 'C_TECH', '500.1', SLACK_OWNER, '<@BCOMPANION> ship the release notes', mentioned=True)
    [(_, task)] = state.state['tasks'].items()
    tasks.reply(task, 'The release notes are out.', outcome='asked you')  # a question: nothing to post
    assert not [m for m in bot.messages if m['text'] == 'Post this?']
    tasks.reply(task, 'The release notes are out.')
    [card] = [m for m in bot.messages if m['text'] == 'Post this?']
    assert 'The release notes are out.' in json.dumps(card) and card['channel'] == 'C_TECH'
    assert not [m for m in bot.messages if m['channel'] == 'C_RANDOM']  # it waits for the owner
    assert ledger.items(task)[-1]['state'] == 'awaiting_owner'


def test_each_channel_offers_the_features_its_app_can_do_and_the_owners_choice_gates_them(apps, monkeypatch):
    bot, _ = apps
    assert [f['key'] for f in chat.features('slack')] == ['errands']  # Slack with the owner's token
    assert [f['key'] for f in chat.features('telegram')] == ['topics']
    assert [f['key'] for f in chat.features('whatsapp')] == ['trigger']
    noticed = []
    monkeypatch.setattr(routing.requests, 'notice', noticed.append)
    on_slack(bot, 'C_TECH', '400.1', 'U_SALAH', '<@U_OWNER> can you look at this?')
    assert len(noticed) == 1  # errands on: the default
    chosen = {'slack': {'errands': False}}
    monkeypatch.setattr(config.COMP, '_config', (time.time(), {**config.COMP.config(), 'features': chosen}))
    on_slack(bot, 'C_TECH', '400.2', 'U_SALAH', '<@U_OWNER> and this?')
    assert len(noticed) == 1 and config.feature('telegram', 'topics') is True


def test_an_inbox_ask_card_on_telegram_still_relays_the_owners_reply(apps, notices_to):
    bot, _ = apps
    notices_to({'approval': 'telegram'})
    set_settings({'requests_channel': 'C_REQ'})
    slack._incoming(routing.route, bot.say('C_REQ', None, '90.1', 'U_SALAH', '<@BCOMPANION> bigger logo'), True)
    [a] = inbox.asks().values()
    assert a['dm'] == TG_OWNER and not [m for m in bot.messages if m['channel'] == 'D_OWNER']
    on_telegram('not this week', message_thread_id=int(a['card']))
    told = bot.messages[-1]
    assert (told['channel'], told['thread_ts']) == ('C_REQ', '90.1') and 'not this week' in json.dumps(told)


def test_work_from_the_hub_for_a_telegram_group_reaches_the_owner_on_telegram(apps, agent):
    bot, _ = apps
    join_group(group(-100777, 'Team'))
    asks.start({'text': 'Announce the release', 'channel': '-100777'})
    [(_, task)] = state.state['tasks'].items()
    assert task['channel'] == TG_OWNER and task['audit']['by'] == TG_OWNER and not bot.messages
    asks.start({'text': 'Announce it here too', 'channel': 'C_TECH'})
    assert {t['channel'] for t in state.state['tasks'].values()} == {TG_OWNER, 'D_OWNER'}


def test_a_whatsapp_call_is_answered_on_whatsapp_only_and_the_others_never_send_there(apps, agent, gowa, monkeypatch):
    bot, fake = apps
    on_whatsapp('/companion what is on the board', chat=WA_GROUP)
    [(_, task)] = state.state['tasks'].items()
    assert task['channel'] == WA_GROUP and task['party'] == {'kind': 'owner', 'user': WA_OWNER}
    assert {b['phone'] for _p, b in gowa.sends()} <= {WA_GROUP} and not bot.messages and not telegram_sends(fake)
    gowa.calls.clear()
    on_telegram('please summarise the open invoices')
    monkeypatch.setattr(bot, 'conversations_history', lambda **kw: {'messages': []})
    on_slack(bot, 'C_TECH', '700.1', SLACK_OWNER, '<@BCOMPANION> check the queue', mentioned=True)
    assert len(agent.started) == 3 and not gowa.sends()


def test_work_from_the_hub_reaches_whatsapps_self_chat_when_it_is_home(apps, agent, gowa, monkeypatch):
    bot, fake = apps
    monkeypatch.setattr(config.COMP, '_config', (time.time(), {**config.COMP.config(), 'home': 'whatsapp'}))
    asks.start({'text': 'Announce the release'})
    [(_, task)] = state.state['tasks'].items()
    assert task['channel'] == WA_OWNER and not bot.messages and not telegram_sends(fake)
    assert {b['phone'] for _p, b in gowa.sends()} == {WA_OWNER}
