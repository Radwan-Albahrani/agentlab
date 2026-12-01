"""The requests channel on Telegram: a group the owner added the bot to, set as the requests channel on the hub. Anyone in
it can tag the bot with an ask; each ask comes to the owner as a card (a topic of their own chat) to approve or decline."""

import pytest
from conftest import GROUP, OWNER, body, feed, join_group, say, sent, set_settings
from fake_telegram import callback, private, user

from bot import inbox, state
from bot import telegram as tg
from bot.shapes import Message

SALAH = user(3003, 'Salah')
BOT = '@companion_bot'


@pytest.fixture(autouse=True)
def requests_group(api, agent):
    join_group(api, GROUP)
    set_settings({'mode': 'tag', 'requests_channel': str(GROUP['id'])})


def keyboard(params):
    return [b for row in (params.get('reply_markup') or {}).get('inline_keyboard', []) for b in row]


def only_ask():
    [a] = state.state['inbox'].values()
    return a


def test_a_tagged_ask_in_the_group_comes_to_the_owner_as_a_card_with_approve_and_decline(api, agent):
    mid = say(f'{BOT} please make the logo bigger', chat=GROUP, frm=SALAH, mid=800)
    ask = only_ask()
    assert (ask['ch'], ask['ts'], ask['user'], ask['status']) == (str(GROUP['id']), str(mid), '3003', 'pending')
    # the card is a topic in the owner's chat; its buttons are on the head message, not on the topic's service message
    [topic] = api.of('createForumTopic')
    assert topic['chat_id'] == int(OWNER) and topic['name'] == '📥 Salah'
    cards = [p for m, p in sent(api, int(OWNER))]
    assert ask['card'] == str(9000) and all(p['message_thread_id'] == 9000 for p in cards)
    edited = [p for p in api.of('editMessageText') if p['chat_id'] == int(OWNER)][-1]
    assert [b['text'] for b in keyboard(edited)] == ['Approve', 'Decline']
    assert edited['message_id'] != 9000  # the head message, never the topic's own id
    assert 'Salah' in body(edited) and 'logo bigger' in body(edited) and 'Team' in body(edited)
    # the colleague is told in the group that it waits for the owner, in a reply to their message
    ack = [p for m, p in sent(api, GROUP['id'])][-1]
    assert ack['reply_parameters']['message_id'] == mid and 'for approval' in body(ack) and 'Sam' in body(ack)
    assert not agent.started  # nothing runs before the owner says so


def test_approving_runs_it_as_their_task_in_the_group_and_the_card_shows_it(api, agent):
    mid = say(f'{BOT} please make the logo bigger', chat=GROUP, frm=SALAH, mid=800)
    head = only_ask()['card']
    api.calls.clear()
    feed(callback('inbox_approve|' + next(iter(state.state['inbox'])), mid=9501, chat=private(), thread=int(head)))
    assert only_ask()['status'] == 'approved'
    [task] = state.state['tasks'].values()
    assert (task['channel'], task['thread_ts']) == (str(GROUP['id']), str(mid))
    assert task['party'] == {'kind': 'colleague', 'user': '3003'} and 'logo bigger' in agent.started[0][2]
    assert any('approved this' in body(p) for m, p in sent(api, GROUP['id']))
    assert 'Approved' in body(next(p for p in api.of('editMessageText') if p['chat_id'] == int(OWNER)))


def test_declining_tells_them_and_runs_nothing(api, agent):
    mid = say(f'{BOT} give me admin', chat=GROUP, frm=SALAH, mid=800)
    api.calls.clear()
    inbox.decide(next(iter(state.state['inbox'])), False)
    assert only_ask()['status'] == 'declined' and not agent.started
    out = [p for m, p in sent(api, GROUP['id'])]
    assert 'declined' in body(out[-1]) and out[-1]['reply_parameters']['message_id'] == mid


def test_the_owner_replying_under_the_card_is_passed_on_to_the_colleague(api, agent):
    mid = say(f'{BOT} please make the logo bigger', chat=GROUP, frm=SALAH, mid=800)
    head = int(only_ask()['card'])
    api.calls.clear()
    say('which logo, the app or the site?', message_thread_id=head)
    [(_, relayed)] = sent(api, GROUP['id'])
    assert 'which logo' in body(relayed) and relayed['reply_parameters']['message_id'] == mid
    assert not agent.started


def test_untagged_talk_in_the_requests_group_is_left_alone_and_never_refused(api, agent):
    say('lunch anyone?', chat=GROUP, frm=SALAH, mid=801)
    say('lunch anyone?', chat=GROUP, frm=user(2002, 'Mallory'), mid=802)
    assert not state.state.get('inbox') and not sent(api) and not agent.started


def test_anyone_in_the_group_may_ask_but_a_dm_stranger_is_still_refused_once(api, agent):
    say(f'{BOT} any news?', chat=GROUP, frm=user(2002, 'Mallory'), mid=803)  # the group's members are who may ask
    assert len(state.state['inbox']) == 1
    api.calls.clear()
    say('hello?', chat=private(2002), frm=user(2002, 'Mallory'))
    say('hello again', chat=private(2002), frm=user(2002, 'Mallory'))
    [(_, refusal)] = sent(api)
    assert refusal['chat_id'] == 2002 and 'private assistant' in body(refusal) and 'Sam' not in body(refusal)


def test_the_message_object_a_group_ask_arrives_as(api, agent, monkeypatch):
    got: list[Message] = []
    monkeypatch.setattr(tg, '_handlers', [*tg._handlers, got.append])
    say(f'{BOT} hello', chat=GROUP, frm=SALAH, mid=804)
    m = got[-1]
    assert (m['channel'], m['thread'], m['user'], m['text'], m['mentioned'], m['dm']) == (
        str(GROUP['id']),
        None,
        '3003',
        'hello',
        True,
        False,
    )
    assert m['native'] is None and m['raw_text'] == f'{BOT} hello'
