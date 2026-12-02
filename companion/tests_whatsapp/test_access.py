"""People the owner gave access on WhatsApp: in their 1:1 chat with the owner, their messages that start with the trigger
word call it as their request; nowhere else, nobody else. The owner gives and takes access with "/leafy /allow" and
"/leafy /deny" in that chat, confirmed there and in the self chat."""

import datetime
import re
import time

import pytest
from conftest import agent_sends, finish, hear, only_task, say, set_settings
from fake_gowa import FRIEND, GROUP, OWNER, payload

from bot import config, machine, mirror, state, t3, t3db, tasks
from bot import whatsapp as wa
from bot import whatsapp_format as fmt

STRANGER = '491700000003@s.whatsapp.net'


def messages(gowa, chat_id=None):
    return [b for p, b in gowa.sends(chat_id) if p == '/send/message']


def in_their_chat(gowa, chat=FRIEND):
    """What reached the person's chat: ('react', emoji), ('send', words) or ('edit', words), signature off."""
    kinds = {'/send/message': 'send'}
    out = []
    for path, b in gowa.sends(chat):
        kind = kinds.get(path) or (
            'react' if path.endswith('/reaction') else 'edit' if path.endswith('/update') else path
        )
        words = b['emoji'] if kind == 'react' else b['message'].removeprefix(fmt.signature('Leafy'))
        out.append((kind, words))
    return out


def theirs(text, chat=FRIEND, sender=FRIEND, **extra):
    """A message the person of `chat` wrote."""
    p = payload(text, chat=chat, from_me=False, sender=sender, **extra)
    hear(p)
    return p


@pytest.fixture
def allowed():
    set_settings({'access': [FRIEND]})


@pytest.mark.usefixtures('allowed')
def test_their_trigger_in_their_chat_is_their_request_the_owner_sees_and_answered_there(gowa, agent, monkeypatch):
    p = theirs('/leafy when is the invoice due?')
    [(_project, _title, prompt)] = agent.started
    assert 'when is the invoice due?' in prompt
    _, task = only_task()
    assert machine.party(task) == {'kind': 'colleague', 'user': FRIEND} and task['audit']['by'] == FRIEND
    assert wa.name(FRIEND) == 'Salah'
    # as a colleague's on Slack: the owner follows it in their self chat, a copy of the talk and a private thread
    assert task['case']['copy']['ch'] == OWNER and task['case']['private']['ch'] == OWNER
    assert in_their_chat(gowa) == [('react', '👀'), ('send', 'Thinking…')]  # it read it, and works on it
    gowa.calls.clear()
    finish(task, monkeypatch, 'On the 15th.')
    assert in_their_chat(gowa) == [('edit', 'Done.')]  # the agent's turn ends with the owner: nothing of it shows
    agent_sends(task, {'type': 'message', 'to': 'colleague', 'text': 'It is due on the 15th.'})
    [answer] = [m for m in messages(gowa, FRIEND) if 'the 15th' in m['message']]
    assert answer['message'].startswith(fmt.signature('Leafy')) and answer['reply_message_id'] == p['id']
    assert {b['phone'] for _p, b in gowa.sends()} == {OWNER, FRIEND}


@pytest.mark.usefixtures('allowed')
def test_nothing_else_of_theirs_is_a_call(gowa, agent):
    theirs('/leafy summarise the group', chat=GROUP)  # in a group, even with access
    theirs('leafy, are you there?')  # no trigger
    theirs('/leafy hi', sender=STRANGER)  # in their chat, but someone else wrote it
    assert not agent.started and not gowa.sends() and not wa._logs and not wa._meta['guests']


@pytest.mark.usefixtures('allowed')
def test_only_their_reply_to_its_message_follows_up_without_the_trigger(gowa, agent):
    theirs('/leafy when is the invoice due?')
    _, task = only_task()
    sent = next(e['id'] for e in wa._logs[FRIEND] if e['me'])  # its 'Thinking…'
    theirs('and the one from March?')  # plain: nothing, even while their task runs
    theirs('the March one', replied_to_id='SOMEONE_ELSES')  # a reply, but not to it
    assert not agent.sent and len(agent.started) == 1
    theirs('and the one from March?', replied_to_id=sent)
    assert len(agent.started) == 1 and 'and the one from March?' in agent.sent[-1][1]
    assert len(state.state['tasks']) == 1 and machine.running(task)


def test_without_access_their_trigger_is_dropped_unanswered(gowa, agent):
    theirs('/leafy do my homework')
    theirs('/leafy hi', chat=STRANGER, sender=STRANGER)
    assert not agent.started and not gowa.calls and not wa._logs and not state.state['tasks']


@pytest.mark.usefixtures('allowed')
def test_their_chat_closes_after_the_window_and_at_once_when_access_goes(gowa, agent, monkeypatch):
    theirs('/leafy hello')
    assert wa._may_send(FRIEND) == ''
    assert wa._may_send(STRANGER) and wa._may_send(GROUP)  # never a new chat, never a group
    wa._meta['guests'][FRIEND]['at'] -= wa.CALL_WINDOW + 1
    gowa.calls.clear()
    assert wa.post(FRIEND, None, 'late') is None and not gowa.sends()
    theirs('/leafy again')  # their call renews it
    assert wa._may_send(FRIEND) == ''
    set_settings({})  # the hub took their access away
    assert (
        wa.post(FRIEND, None, 'still there?') is None and 'writes only in a chat you called it from' in wa.last_error()
    )


def test_the_owner_allows_and_denies_in_their_chat_and_hears_back_there_and_in_the_self_chat(gowa, agent):
    gowa.history[FRIEND] = [{'id': 'X1', 'is_from_me': False, 'sender_display_name': 'Salah K', 'timestamp': 't'}]
    allow = say('/leafy /allow', chat=FRIEND)
    assert config.access_list() == [FRIEND]
    assert not agent.started and not wa._meta['calls']
    # answered where the owner said it: ✅ on the command and one line, then logged in the self chat
    assert in_their_chat(gowa) == [
        ('react', '✅'),
        ('send', 'Salah K can now call me here: start a message with /leafy.'),
    ]
    assert gowa.sends(FRIEND)[0][0] == f'/message/{allow["id"]}/reaction'  # on the command itself
    [told] = messages(gowa, OWNER)
    assert 'Salah K (+491700000002)' in told['message'] and 'can call me now' in told['message']
    gowa.calls.clear()
    say('/leafy /allow', chat=FRIEND)
    assert in_their_chat(gowa)[1] == ('send', 'Salah K could already call me here: a message that starts with /leafy.')
    theirs('/leafy hi')
    assert len(agent.started) == 1 and wa._may_send(FRIEND) == ''
    gowa.calls.clear()
    say('/leafy /deny', chat=FRIEND)
    assert config.access_list() == []
    assert in_their_chat(gowa) == [('react', '✅'), ('send', "Access removed: I won't answer /leafy here any more.")]
    [told] = messages(gowa, OWNER)
    assert 'can no longer call me' in told['message']
    gowa.calls.clear()
    say('/Leafy /REMOVE', chat=FRIEND)
    assert in_their_chat(gowa)[1] == ('send', 'There was no access to remove.')
    assert 'had no access' in messages(gowa, OWNER)[-1]['message']
    wa._meta['commands'][FRIEND] -= wa.COMMAND_REPLY + 1  # the answer's moment has passed: the chat is closed again
    assert wa._may_send(FRIEND)
    theirs('/leafy hi again')
    assert len(agent.started) == 1


def test_the_owners_commands_do_nothing_in_a_group_and_point_to_the_chat_from_the_self_chat(gowa, agent):
    say('/leafy /allow', chat=GROUP)
    assert config.access_list() == [] and not gowa.sends() and not agent.started
    say('/leafy /allow')
    assert config.access_list() == [] and not agent.started
    [hint] = messages(gowa)
    assert hint['phone'] == OWNER and 'in your chat with the person' in hint['message']


def test_only_the_owner_gives_access(gowa, agent):
    theirs('/leafy /allow')
    assert config.access_list() == [] and not gowa.calls


@pytest.mark.usefixtures('allowed')
def test_the_case_says_it_is_their_whatsapp_chat_with_the_owner(gowa, agent):
    theirs('/leafy hi')
    _, task = only_task()
    assert task['audit']['via'] == 'in your WhatsApp chat with Salah (+491700000002)'
    assert any('in your WhatsApp chat with Salah' in m['message'] for m in messages(gowa, OWNER))
    assert wa.via(OWNER) == wa.via(GROUP) == ''  # the self chat and groups read as any app's


@pytest.mark.usefixtures('allowed')
def test_they_are_named_as_the_owner_saved_them(gowa, agent):
    theirs('/leafy hi', sender_display_name='Yosef Ahmed')  # GOWA's name: the owner's contact name, else theirs
    assert (
        wa.name(FRIEND) == 'Yosef Ahmed' and wa.via(FRIEND) == 'in your WhatsApp chat with Yosef Ahmed (+491700000002)'
    )


STATUS = re.compile(r'Thinking…|Working on it…|Still working… \(\d+ min\)|Done\.')


@pytest.mark.usefixtures('allowed')
def test_their_status_says_only_how_long_while_it_works_and_the_case_ticks_and_mirrors(gowa, agent, monkeypatch):
    theirs('/leafy sort my invoices')
    _, task = only_task()
    [status] = [e for e in wa._logs[FRIEND] if e.get('status')]
    step = 'Reading invoices.pdf; waiting for Sam to approve'
    running = {'running': True, 'last_status': 'running', 'last_done': '', 'requests': [], 'prs': []}
    for minutes in (2, 5, 9, 20):  # WhatsApp lets it edit for about 15 minutes: then it stops
        status['at'] = status['shown'] = time.time() - minutes * 60
        task.update(last_status='', last_status_at=0, line={**task['line'], 'since': status['at']})
        snap = {**running, 'messages': [('m1', t3db.stamp(), step)], 'workers': []}
        monkeypatch.setattr(t3, 'snapshot', lambda tid, since, snap=snap: snap)
        tasks.tick(task)
        mirror.sync(task)
    tasks.tick(task)  # throttled: no edit within STATUS_GAP of the last
    finish(task, monkeypatch, 'Sorted.')
    agent_sends(task, {'type': 'message', 'to': 'colleague', 'text': 'Sorted them by month.'})
    mirror.sync(task)
    seen = in_their_chat(gowa)
    assert seen[:2] == [('react', '👀'), ('send', 'Thinking…')]
    assert [w for k, w in seen if k == 'edit'] == ['Working on it…', 'Still working… (5 min)', 'Still working… (9 min)']
    assert seen[-1] == ('send', 'Sorted them by month.')
    assert [w for _k, w in seen[1:-1] if not STATUS.fullmatch(w)] == [] and len(seen) == 6, seen
    assert all('invoices.pdf' not in str(b) and 'Sam' not in str(b) for _p, b in gowa.sends(FRIEND))
    copies = task['mirror']['copies']
    assert copies and all(c['state'] in ('copied', 'edited') for c in copies.values())


@pytest.mark.usefixtures('allowed')
def test_the_status_becomes_the_answer_when_it_comes_before_the_turn_ends(gowa, agent, monkeypatch):
    theirs('/leafy quick one')
    _, task = only_task()
    agent_sends(task, {'type': 'message', 'to': 'colleague', 'text': 'Here you go.'})
    assert in_their_chat(gowa)[1:] == [('send', 'Thinking…'), ('edit', 'Here you go.')]  # one message, not two
    finish(task, monkeypatch, 'Sent it.')
    assert in_their_chat(gowa)[1:] == [('send', 'Thinking…'), ('edit', 'Here you go.')]  # never "Done." over it


def stored(text, ago, mid, sender=FRIEND, from_me=False):
    """A message in GOWA's store, `ago` seconds old."""
    at = datetime.datetime.fromtimestamp(time.time() - ago, datetime.UTC).strftime('%Y-%m-%dT%H:%M:%SZ')
    return {
        'id': mid,
        'timestamp': at,
        'is_from_me': from_me,
        'content': text,
        'sender_jid': sender,
        'sender_display_name': 'Sam' if from_me else 'Salah',
    }


def restart():
    """The companion stops and starts again: what it kept is all it knows, then it replays what it missed."""
    wa._dirty.add('meta')
    wa._flush(force=True)
    for kept in (wa._meta, wa._logs, wa._ts):
        kept.clear()
    wa._sent.clear()
    wa._seen.clear()
    wa._loaded[0] = False
    wa._load()
    wa._catch_up()


@pytest.fixture
def down_an_hour(gowa):
    """It last heard a message an hour ago, then was down."""
    wa._meta['heard'] = time.time() - 3600


@pytest.mark.usefixtures('allowed', 'down_an_hour')
def test_a_call_made_while_it_was_down_is_handled_once_in_order_after_restarts(gowa, agent):
    gowa.history[FRIEND] = [
        stored('/leafy second', 600, 'W2'),
        stored('/leafy before it went down', 7200, 'W0'),  # heard then, or dropped then: never again
        stored('just chatting', 3000, 'W9'),  # no trigger: never a call
        stored('/leafy first', 1200, 'W1'),
        stored('/leafy a note', 1100, 'W8', sender=wa._meta['owner'], from_me=True),  # the owner's, with the trigger
    ]
    restart()
    assert [t for _p, t, _m in agent.started] == ['first', 'a note', 'second']
    restart()
    assert len(agent.started) == 3
    # their chat's window counts from their call's time, not from the replay
    assert wa._meta['guests'][FRIEND]['at'] == pytest.approx(time.time() - 600, abs=5)
    # in their chat, until the agent answers: 👀 and a status message for each of their calls, 👀 for the owner's (its
    # status waits STATUS_DELAY for an answer)
    seen, theirs_, owners = in_their_chat(gowa), [('react', '👀'), ('send', 'Thinking…')], [('react', '👀')]
    assert seen == theirs_ + owners + theirs_


@pytest.mark.usefixtures('down_an_hour')
def test_replay_drops_a_call_from_someone_removed_meanwhile_and_other_peoples_chats(gowa, agent):
    set_settings({'access': [FRIEND]})
    gowa.history[FRIEND] = [stored('/leafy are you there?', 600, 'W1')]
    gowa.history[STRANGER] = [stored('/leafy hi', 600, 'W2', sender=STRANGER)]
    gowa.history[GROUP] = [stored('/leafy summarise', 600, 'W3')]
    set_settings({})  # the owner took their access away while it was down
    restart()
    assert not agent.started and not wa._meta['guests']
    asked = {p for _m, p, _b in gowa.calls if p.startswith('/chat/')}
    assert asked == {f'/chat/{OWNER}/messages'}  # never a scan of all chats: only the self chat and allowed people's


@pytest.mark.usefixtures('allowed', 'down_an_hour')
def test_replay_ignores_a_group_and_what_is_older_than_a_day(gowa, agent):
    wa._meta['heard'] = time.time() - 3 * 86400  # down for three days
    wa._meta['calls'][GROUP] = time.time() - 3600  # the owner called it in the group before
    gowa.history[GROUP] = [stored('/leafy summarise', 600, 'G1', sender=FRIEND)]
    gowa.history[FRIEND] = [stored('/leafy old', wa.CALL_WINDOW + 60, 'W1'), stored('/leafy new', 60, 'W2')]
    restart()
    assert [t for _p, t, _m in agent.started] == ['new']


@pytest.mark.usefixtures('allowed', 'down_an_hour')
def test_an_answer_after_their_window_closed_goes_to_the_owner_with_a_note(gowa, agent, monkeypatch):
    wa._meta['heard'] = time.time() - 2 * 86400  # down for two days
    gowa.history[FRIEND] = [stored('/leafy when is it due?', wa.CALL_WINDOW - 60, 'W1')]
    restart()
    _, task = only_task()
    finish(task, monkeypatch, 'On the 15th.')
    wa._meta['guests'][FRIEND]['at'] -= 120  # the agent took longer than the minute left
    gowa.calls.clear()
    agent_sends(task, {'type': 'message', 'to': 'colleague', 'text': 'It is due on the 15th.'})
    assert not messages(gowa, FRIEND)
    [moved] = [m for m in messages(gowa, OWNER) if 'the 15th' in m['message']]
    assert 'Not sent to Salah' in moved['message'] and 'writes only in a chat you called it from' in moved['message']


@pytest.mark.usefixtures('allowed')
def test_the_hub_lists_them_by_name_and_number(gowa, agent):
    assert wa.colleagues() == [{'id': FRIEND, 'name': '+491700000002', 'avatar': ''}]
    theirs('/leafy hi')
    assert wa.colleagues()[0]['name'] == 'Salah (+491700000002)'
