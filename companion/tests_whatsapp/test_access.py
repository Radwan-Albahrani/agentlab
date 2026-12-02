"""People the owner gave access on WhatsApp: in their 1:1 chat with the owner, their messages that start with the trigger
word call it as their request; nowhere else, nobody else. The owner gives and takes access with "/leafy /allow" and
"/leafy /deny" in that chat, confirmed only in the self chat."""

import pytest
from conftest import agent_sends, finish, hear, only_task, say, set_settings
from fake_gowa import FRIEND, GROUP, OWNER, payload

from bot import config, machine, state
from bot import whatsapp as wa
from bot import whatsapp_format as fmt

STRANGER = '491700000003@s.whatsapp.net'


def messages(gowa, chat_id=None):
    return [b for p, b in gowa.sends(chat_id) if p == '/send/message']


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
    assert not messages(gowa, FRIEND)  # no thinking lines or status in front of them
    gowa.calls.clear()
    finish(task, monkeypatch, 'On the 15th.')
    assert {b['phone'] for _p, b in gowa.sends()} == {OWNER}  # the agent's turn ends with the owner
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


def test_the_owner_allows_and_denies_in_their_chat_and_hears_back_only_in_the_self_chat(gowa, agent):
    gowa.history[FRIEND] = [{'id': 'X1', 'is_from_me': False, 'sender_display_name': 'Salah K', 'timestamp': 't'}]
    say('/leafy /allow', chat=FRIEND)
    assert config.access_list() == [FRIEND]
    assert not agent.started and not wa._meta['calls'] and not messages(gowa, FRIEND)
    [told] = messages(gowa)
    assert (
        told['phone'] == OWNER and 'Salah K (+491700000002)' in told['message'] and 'can call me now' in told['message']
    )
    theirs('/leafy hi')
    assert len(agent.started) == 1 and wa._may_send(FRIEND) == ''
    gowa.calls.clear()
    say('/leafy /deny', chat=FRIEND)
    assert config.access_list() == [] and wa._may_send(FRIEND)
    [told] = messages(gowa)
    assert told['phone'] == OWNER and 'can no longer call me' in told['message']
    say('/Leafy /REMOVE', chat=FRIEND)
    assert 'had no access' in messages(gowa)[-1]['message']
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
def test_the_hub_lists_them_by_name_and_number(gowa, agent):
    assert wa.colleagues() == [{'id': FRIEND, 'name': '+491700000002', 'avatar': ''}]
    theirs('/leafy hi')
    assert wa.colleagues()[0]['name'] == 'Salah (+491700000002)'
