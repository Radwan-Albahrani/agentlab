"""Scenarios 5-8: post.json (channel and DMs), button polls, hub asks, product-update drafts."""

import json
import os
import shutil
import time
from datetime import datetime, timedelta

import pytest
from conftest import GROUP, OWNER, agent_sends, body, everything, feed, join_group, say, sent, topic_of
from fake_telegram import api_error, callback, group, message, private, user

from bot import asks, config, drafts, ledger, polls, state, t3

ALI = user(4004, 'Ali', 'Khan')
UPDATES = group(-100555, 'Updates')


def only_task():
    [(k, t)] = state.state['tasks'].items()
    return k, t


def keyboard(params):
    return [b for row in (params.get('reply_markup') or {}).get('inline_keyboard', []) for b in row]


@pytest.fixture
def task(api, agent):
    join_group(api, GROUP)
    say('please post the release note to the team')
    _, t = only_task()
    api.calls.clear()
    return t


# --- 5. messages to a channel or people: preview with buttons in the owner's chat, then out ----------------------


def send_item(task, **item):
    """The agent drops a message item in its outbox and the outbox takes it."""
    agent_sends(task, {'type': 'message', **item})


def item_of(task):
    return ledger.items(task)[-1]


def card_ts(task):
    return int(item_of(task)['card']['ts'])


def test_a_post_is_previewed_with_buttons_then_sent_to_the_group_when_posted(api, task):
    send_item(task, to='#Team', text='Release 4.2 is out. **Thanks** all!')
    [(_, preview)] = sent(api)
    assert preview['chat_id'] == int(OWNER) and preview['message_thread_id'] == int(task['thread_ts'])
    assert 'To #Team' in body(preview) and 'Release 4.2 is out' in body(preview)
    assert [b['text'] for b in keyboard(preview)] == ['Post it', "Don't post"]
    assert all('|' in b['callback_data'] and len(b['callback_data'].encode()) <= 64 for b in keyboard(preview))
    assert not [p for m, p in sent(api, GROUP['id'])]  # nothing posted yet
    assert item_of(task)['state'] == 'awaiting_owner'
    # the owner presses Post it
    api.calls.clear()
    feed(callback(keyboard(preview)[0]['callback_data'], mid=card_ts(task), thread=int(task['thread_ts'])))
    assert api.of('answerCallbackQuery')[0]['callback_query_id'].startswith('cq')
    [(_m, post)] = sent(api, GROUP['id'])
    assert 'Release 4.2 is out. **Thanks** all!' in body(post) and 'message_thread_id' not in post
    edited = [p for p in api.of('editMessageText') if p['message_id'] == card_ts(task)]
    assert edited and 'Posting' in body(edited[0]) and edited[0]['reply_markup'] == {'inline_keyboard': []}
    assert 'Message posted in #Team' in everything(api)
    assert item_of(task)['state'] == 'sent'


def test_skip_does_not_post(api, task):
    send_item(task, to=str(GROUP['id']), text='Hello team')
    api.calls.clear()
    feed(callback('post_skip|' + state.key_of(task), mid=card_ts(task), thread=int(task['thread_ts'])))
    assert not sent(api, GROUP['id']) and 'Not posted' in body(api.of('editMessageText')[0])
    assert item_of(task)['state'] == 'rejected'


def test_only_the_owner_can_press_the_buttons(api, task):
    send_item(task, to='#Team', text='Hello team')
    api.calls.clear()
    feed(callback('post_send|' + state.key_of(task), mid=card_ts(task), frm=user(2002, 'Mallory')))
    assert not sent(api) and item_of(task)['state'] == 'awaiting_owner'


def test_a_channel_the_bot_is_not_in_is_refused_in_the_preview_thread(api, task):
    send_item(task, to='#-100999', text='Hello')
    it = item_of(task)
    assert it['state'] == 'refused' and 'I am not in' in it['note'] and not keyboard(sent(api)[-1][1])


def test_a_dm_to_someone_who_never_started_the_bot_fails_with_a_clear_message(api, task):
    say('hello all', chat=GROUP, frm=ALI)  # Ali is known (he wrote in the group) but never started the bot
    api.fail['getChat'] = [api_error(400, 'Bad Request: chat not found')]
    send_item(task, to='Ali', text='Lunch at 1?')
    [(_m, preview)] = sent(api)
    assert 'To [Ali Khan](tg://user?id=4004) by DM' in body(preview)
    assert [b['text'] for b in keyboard(preview)] == ['Send it', "Don't send"]
    api.calls.clear()
    feed(callback(keyboard(preview)[0]['callback_data'], mid=card_ts(task)))
    assert not [1 for m, p in sent(api) if p['chat_id'] == 4004]
    it = item_of(task)
    assert it['state'] == 'failed'
    assert "couldn't send it to Ali Khan by DM" in it['note'] and "hasn't started the bot in Telegram yet" in it['note']


def test_a_dm_goes_out_once_the_person_has_started_the_bot(api, task):
    say('hello all', chat=GROUP, frm=ALI)  # a colleague: seen in the group the owner added the bot to
    say('/start', chat=private(4004), frm=ALI)
    api.calls.clear()
    send_item(task, to=['Ali'], text='Lunch at 1?')
    feed(callback('post_send|' + state.key_of(task), mid=card_ts(task), thread=int(task['thread_ts'])))
    [(_m, dm)] = sent(api, 4004)
    assert 'Lunch at 1?' in body(dm) and 'message_thread_id' not in dm
    assert 'sent to Ali Khan by DM' in everything(api)


def test_a_post_where_the_task_lives_goes_out_without_asking(api, agent):
    join_group(api, GROUP)
    mid = say('@companion_bot announce lunch', chat=GROUP)
    _, task = only_task()
    api.calls.clear()
    send_item(task, to='-100777', text='Lunch is ready')
    (_m, p), *_note = sent(api, GROUP['id'])  # the post, then the note that it went out
    assert 'reply_parameters' not in p and 'message_thread_id' not in p  # a new message in the group, not a reply
    assert mid and 'Lunch is ready' in body(p) and item_of(task)['state'] == 'sent'


# --- 6. button polls -----------------------------------------------------------------------------------------------


def start_poll(api, task, **extra):
    closes = (datetime.now() + timedelta(days=1)).isoformat()
    poll = {'question': 'Where to eat?', 'options': ['Thai', 'Pizza', 'Tacos'], 'closes': closes, **extra}
    send_item(task, to='#Team', poll=poll)
    assert 'Where to eat?' in everything(api) and 'Nothing has been posted yet' in everything(api)
    api.calls.clear()
    feed(callback('post_send|' + state.key_of(task), mid=card_ts(task), thread=int(task['thread_ts'])))
    [pid] = state.state['polls']
    return state.state['polls'][pid]


def votes(api, poll, who, i):
    feed(callback(f'poll_vote_{i}|{poll["id"]}:{i}', mid=int(poll['ts']), chat=GROUP, frm=who))


def test_a_button_poll_in_a_group_counts_votes_and_closes(api, task):
    poll = start_poll(api, task)
    [(m, p)] = [(m, p) for m, p in sent(api, GROUP['id'])]
    assert m == 'sendRichMessage' and 'Where to eat?' in body(p)
    assert [b['text'] for b in keyboard(p)] == ['Thai', 'Pizza', 'Tacos']
    assert [b['callback_data'] for b in keyboard(p)] == [f'poll_vote_{i}|{poll["id"]}:{i}' for i in range(3)]
    # a separate close button goes to the owner's own chat, not the group
    [close] = [
        p for m, p in sent(api, int(OWNER)) if keyboard(p) and keyboard(p)[0]['callback_data'].startswith('poll_close')
    ]
    assert 'Where to eat?' in body(close) and 'in #Team' in body(close)
    assert close['message_thread_id'] == int(task['thread_ts'])
    close_id = api.ids[int(OWNER)]  # the close button is the last message sent to the owner
    # two people vote; counts are edited in place
    api.calls.clear()
    votes(api, poll, user(2002, 'Mallory'), 0)
    votes(api, poll, user(3003, 'Salah'), 0)
    votes(api, poll, user(3003, 'Salah'), 1)
    edit = api.of('editMessageText')[-1]
    assert edit['chat_id'] == GROUP['id'] and edit['message_id'] == int(poll['ts'])
    text = body(edit)
    assert 'Thai' in text and '1 vote' in text and 'Mallory' in text and 'Salah' in text
    assert len(keyboard(edit)) == 3  # still open: buttons stay
    assert polls.counts(poll) == [1, 1, 0]  # single choice: Salah's second tap moved his vote
    # only the owner closes it, from the button in their chat
    api.calls.clear()
    feed(callback('poll_close|' + poll['id'], mid=close_id, frm=user(2002, 'Mallory')))
    assert poll['state'] == 'open'
    feed(callback('poll_close|' + poll['id'], mid=close_id))
    assert poll['state'] == 'closed'
    final = [p for p in api.of('editMessageText') if p['chat_id'] == GROUP['id']][-1]
    assert not keyboard(final) and 'closed' in body(final)
    result = [p for m, p in sent(api, GROUP['id'])][-1]
    assert 'wins' in body(result) or 'tie' in body(result)
    assert result['reply_parameters']['message_id'] == int(poll['ts'])  # announced under the poll
    owner_edit = [p for p in api.of('editMessageText') if p['chat_id'] == int(OWNER)][-1]
    assert owner_edit['message_id'] == close_id and 'Poll closed' in body(owner_edit)


def test_a_poll_closes_by_itself_when_its_time_is_up(api, task):
    poll = start_poll(api, task)
    votes(api, poll, user(2002, 'Mallory'), 2)
    poll['closes'] = time.time() - 1
    api.calls.clear()
    polls.tick()
    assert poll['state'] == 'closed'
    assert 'Tacos' in everything(api) and 'wins' in everything(api)


def test_a_vote_on_a_poll_the_bot_no_longer_knows_is_ignored(api, task):
    feed(callback('poll_vote_0|deadbeef:0', mid=5, chat=GROUP, frm=user(2002)))
    assert not sent(api) and not api.of('editMessageText')


def test_a_long_poll_button_value_survives_the_64_byte_limit(api, task):
    poll = start_poll(api, task, options=['A' * 70, 'B' * 70])
    [(_m, p)] = sent(api, GROUP['id'])
    data = [b['callback_data'] for b in keyboard(p)]
    assert all(len(d.encode()) <= 64 for d in data)
    votes_before = polls.voters(poll)
    api.calls.clear()
    feed(callback(data[1], mid=int(poll['ts']), chat=GROUP, frm=user(2002, 'Mallory')))
    assert polls.counts(poll) == [0, 1] and polls.voters(poll) == votes_before + 1


# --- 7. hub asks ---------------------------------------------------------------------------------------------------


def write_ask(name, **data):
    with open(os.path.join(config.COMP.asks_dir, name + '.json'), 'w') as f:
        json.dump(data, f)


def test_a_hub_ask_starts_in_a_new_topic(api, agent):
    join_group(api, GROUP)
    write_ask('a1', text='Remind the team about the offsite on Friday', channel='-100777')
    asks.tick()
    [topic] = api.of('createForumTopic')
    assert topic['chat_id'] == int(OWNER) and 'Remind the team' in topic['name']
    tid = topic_of(api)
    [(_m, head)] = [(m, p) for m, p in sent(api)][:1]
    assert head['message_thread_id'] == int(tid) and 'From the hub' in body(head) and 'for #Team' in body(head)
    assert 'You see the post here before it goes out.' in body(head)
    k, task = only_task()
    assert k == f'{OWNER}:{tid}' and task['preview'] is True
    [(_, _title, prompt)] = agent.started
    assert 'Remind the team about the offsite' in prompt and '-100777' in prompt
    # the owner answers inside the topic: the same task continues
    api.calls.clear()
    feed(message('make it friendlier', chat=private(), message_thread_id=int(tid)))
    assert agent.sent[-1] == ('T_1', 'make it friendlier') and len(agent.started) == 1


def test_a_hub_ask_without_review_says_it_goes_out_without_asking(api, agent):
    write_ask('a2', text='Say hi', review=False)
    asks.tick()
    assert 'It goes out without asking you.' in everything(api)


def test_a_hub_ask_that_t3_cannot_start_is_reported(api, monkeypatch):
    monkeypatch.setattr(t3, 'start_thread', lambda project, title, msg, fast=False: (None, 'no capacity'))
    write_ask('a3', text='Say hi')
    asks.tick()
    assert "couldn't start on it: no capacity" in everything(api) and not state.state['tasks']


def test_a_hub_ask_when_telegram_refuses_the_message_is_reported_to_the_hub(api, agent):
    api.fail['sendRichMessage'] = [api_error(403, 'Forbidden: bot was blocked by the user')]
    api.fail['createForumTopic'] = []
    write_ask('a4', text='Say hi')
    asks.tick()
    assert not state.state['tasks'] and not agent.started


# --- 8. product-update drafts --------------------------------------------------------------------------------------

KEY = '2026-11-01'


@pytest.fixture
def draft(api, agent, monkeypatch):
    join_group(api, UPDATES)
    d = os.path.join(drafts.DRAFTS, KEY)
    os.makedirs(d, exist_ok=True)
    monkeypatch.setattr(drafts, '_refused', {})
    yield d
    shutil.rmtree(d)


def write(d, text, revision, images=('shot.png',)):
    with open(os.path.join(d, 'update.md'), 'w', encoding='utf-8') as f:
        f.write(text)
    for name in images:
        with open(os.path.join(d, name), 'wb') as f:
            f.write(b'png-bytes')
    ready = os.path.join(d, 'ready.json')
    with open(ready, 'w') as f:
        json.dump({'title': 'Weekly', 'revision': revision}, f)
    stamp = time.time() + 100 + revision
    os.utime(ready, (stamp, stamp))


def buttons_of(api):
    m = [p for m, p in sent(api, int(OWNER)) if keyboard(p)]
    return m[-1], api.ids[int(OWNER)]


def test_a_draft_is_previewed_in_a_topic_posted_and_then_revised_in_place(api, draft):
    write(draft, '**News**\n\n![Live wall](shot.png)\n\n- Seeds history\n- Faster search', 1)
    drafts.tick()
    [topic] = api.of('createForumTopic')
    assert 'Product update: Weekly' in topic['name']
    tid = int(topic_of(api))
    [(photo, files)] = [(p, f) for m, p, f in api.calls if m == 'sendPhoto']
    assert photo['chat_id'] == int(OWNER) and photo['message_thread_id'] == tid
    assert files['photo'] == ('shot.png', b'png-bytes')
    assert photo['parse_mode'] == 'HTML' and '<b>News</b>' in photo['caption'] and '![' not in photo['caption']
    prompt_msg, last_id = buttons_of(api)
    assert [b['text'] for b in keyboard(prompt_msg)] == ['Post to the channel', 'Discard']
    assert 'Draft for #Updates' in body(prompt_msg)
    st = state.state['drafts'][KEY]
    assert st['thread'] == str(tid) and st['status'] == 'pending'
    # Post: the same photo with the same caption goes to the product updates channel
    api.calls.clear()
    feed(callback(f'draft_post|{KEY}', mid=last_id, chat=private(), thread=tid))
    [(photo, files)] = [(p, f) for m, p, f in api.calls if m == 'sendPhoto']
    assert photo['chat_id'] == -100555 and '<b>News</b>' in photo['caption'] and 'message_thread_id' not in photo
    assert st['status'] == 'posted' and st['posted']['channel'] == '-100555' and st['posted']['files']
    posted_ts = int(st['posted']['ts'])
    assert 'Posted to #Updates' in body(api.of('editMessageText')[-1])
    # the owner replies in the topic: a revision starts, then the caption of the posted message is edited
    api.calls.clear()
    feed(message('shorter please', chat=private(), message_thread_id=tid))
    assert st['status'] == 'revising'
    write(draft, '**News**\n\n- Faster search only', 2)
    drafts.tick()
    assert st['status'] == 'editing'
    prompt_msg, last_id = buttons_of(api)
    assert [b['text'] for b in keyboard(prompt_msg)] == ['Update the post', 'Keep it as it is']
    api.calls.clear()
    feed(callback(f'draft_post|{KEY}', mid=last_id, chat=private(), thread=tid))
    [edit] = api.of('editMessageCaption')
    assert edit['chat_id'] == -100555 and edit['message_id'] == posted_ts and edit['parse_mode'] == 'HTML'
    assert 'Faster search only' in edit['caption'] and 'Seeds history' not in edit['caption']
    assert not [1 for m, p, f in api.calls if m == 'sendPhoto' and p['chat_id'] == -100555]  # nothing re-posted
    assert st['status'] == 'posted' and 'Updated the post in #Updates' in body(api.of('editMessageText')[-1])


def test_a_lost_posted_message_id_is_looked_up_with_find_upload(api, draft):
    write(draft, 'First', 1)
    drafts.tick()
    _, last_id = buttons_of(api)
    feed(callback(f'draft_post|{KEY}', mid=last_id, chat=private()))
    st = state.state['drafts'][KEY]
    real = st['posted']['ts']
    st['posted']['ts'] = None
    st['status'] = 'revising'
    write(draft, 'Second', 2)
    drafts.tick()
    _, last_id = buttons_of(api)
    api.calls.clear()
    feed(callback(f'draft_post|{KEY}', mid=last_id, chat=private()))
    [edit] = api.of('editMessageCaption')
    assert edit['message_id'] == int(real)


def test_a_discarded_draft_posts_nothing(api, draft):
    write(draft, 'First', 1)
    drafts.tick()
    _, last_id = buttons_of(api)
    api.calls.clear()
    feed(callback(f'draft_discard|{KEY}', mid=last_id, chat=private()))
    assert not sent(api, -100555) and 'Discarded' in body(api.of('editMessageText')[-1])


def test_a_draft_with_a_video_goes_out_as_a_video(api, draft):
    write(draft, 'With a clip', 1, images=('demo.mp4',))
    drafts.tick()
    [(video, files)] = [(p, f) for m, p, f in api.calls if m == 'sendVideo']
    assert video['message_thread_id'] and files['video'][0] == 'demo.mp4' and video['caption'] == 'With a clip'


def test_a_refused_upload_is_not_reported_as_posted(api, draft):
    write(draft, 'First', 1)
    drafts.tick()
    _, last_id = buttons_of(api)
    api.fail['sendPhoto'] = [api_error(403, 'Forbidden: bot is not a member of the channel chat')]
    api.fail['sendDocument'] = [api_error(403, 'Forbidden: bot is not a member of the channel chat')]
    api.calls.clear()
    feed(callback(f'draft_post|{KEY}', mid=last_id, chat=private()))
    st = state.state['drafts'][KEY]
    assert st['status'] == 'pending'  # still waiting: the owner can tap again
    assert 'Posting failed' in everything(api) and 'Posted to' not in everything(api)
