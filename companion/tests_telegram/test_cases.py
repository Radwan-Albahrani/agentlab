"""Cases and the mirror on Telegram: a colleague given access writes to the bot (privately or in a group); the owner
follows it in two topics of their own chat (the copy of the colleague's conversation, and a private one), and the copy is
kept in line with what was said there (bot/mirror.py reads the thread back through chat.replies)."""

import pytest
from conftest import GROUP, OWNER, agent_sends, body, feed, join_group, say, sent, set_settings
from fake_telegram import api_error, message, private, user

from bot import chat, ledger, machine, mirror, state, t3
from bot import telegram as tg

SALAH = user(3003, 'Salah')
BOT = '@companion_bot'


@pytest.fixture(autouse=True)
def friend(monkeypatch, agent):
    set_settings({'mode': 'tag', 'access': ['3003']})
    monkeypatch.setattr(t3, 'triage', lambda prompt: {'ok': True, 'result': 'It is checking.'})


def only_task():
    [t] = state.state['tasks'].values()
    return t


def topics(api):
    """[(chat, name, id)] of the topics the bot created, in order (the fake numbers them from 9000)."""
    return [(p['chat_id'], p['name'], 9000 + i) for i, p in enumerate(api.of('createForumTopic'))]


def in_thread(api, chat_id, thread):
    """The bodies of what the bot sent into one topic, in order."""
    return [body(p) for m, p in sent(api, chat_id) if p.get('message_thread_id') == thread]


def copies(api, task):
    """What the copy topic shows of the thread: the bodies the mirror sent there (the case's head excluded)."""
    c = task['case']['copy']
    return [b for b in in_thread(api, int(c['ch']), int(c['ts'])) if '  ·  ' in b]


def test_a_colleague_writing_privately_opens_a_case_of_two_topics_in_the_owners_chat(api, agent):
    say('Hi, how many trees offset 1 MW?', chat=private(3003), frm=SALAH, mid=60)
    task = only_task()
    assert machine.party(task) == {'kind': 'colleague', 'user': '3003'}
    # their own chat gets the task's topic, the owner's chat the case's two: the copy and the private one
    (theirs, mine_copy, mine_private) = topics(api)
    assert theirs[0] == 3003 and mine_copy[:2] == (1001, '📋 Salah') and mine_private[:2] == (1001, '🔒 Salah')
    assert task['thread_ts'] == str(theirs[2]) and task['channel'] == '3003'
    case = task['case']
    assert case['copy']['ch'] == OWNER and case['copy']['ts'] == str(mine_copy[2])
    assert case['private']['ch'] == OWNER and case['private']['ts'] == str(mine_private[2])
    assert machine.split(task) and agent.started and 'trees offset' in agent.started[0][2]
    # the copy topic: its head, then the colleague's message as it was, who wrote it and where
    [line] = [b for b in copies(api, task) if 'trees offset' in b]
    assert line.startswith('**Salah**  ·  DM with Companion') and '> Hi, how many trees offset 1 MW?' in line
    assert case['copy']['ts'] in {str(m[2]) for m in topics(api)}
    assert task['mirror']['copies']['60']['state'] == 'copied'


def test_what_is_said_in_the_thread_afterwards_is_copied_in_order_and_edits_follow(api, agent):
    say('Hi, how many trees offset 1 MW?', chat=private(3003), frm=SALAH, mid=60)
    task = only_task()
    topic = int(task['thread_ts'])
    api.calls.clear()
    feed(message('and per year?', chat=private(3003), frm=SALAH, mid=61, message_thread_id=topic))
    agent_sends(task, {'type': 'message', 'to': 'colleague', 'text': 'About 3,000 trees a year.'})
    seen = copies(api, task)
    assert [next(w for w in ('per year', '3,000') if w in b) for b in seen] == ['per year', '3,000']
    assert seen[0].startswith('**Salah**') and seen[1].startswith('**Companion**')
    assert {c['state'] for c in task['mirror']['copies'].values()} == {'copied'}  # the companion's own lines too
    # the colleague edits their message: its copy is changed in place and marked edited
    api.calls.clear()
    feed(
        {
            'update_id': 77,
            'edited_message': {
                'message_id': 61,
                'date': 1,
                'edit_date': 2,
                'chat': private(3003),
                'from': SALAH,
                'message_thread_id': topic,
                'text': 'and per month?',
            },
        }
    )
    [edit] = [p for p in api.of('editMessageText') if 'per month' in body(p)]
    assert edit['chat_id'] == int(OWNER) and '_edited_' in body(edit) and '> and per month?' in body(edit)
    assert task['mirror']['copies']['61']['state'] == 'edited'
    # a sync with nothing new changes nothing
    api.calls.clear()
    mirror.sync(task)
    assert not [m for m, p, f in api.calls if m.startswith(('send', 'edit'))]


def test_a_copy_telegram_says_is_gone_is_posted_again_once(api, agent):
    say('Hi, how many trees offset 1 MW?', chat=private(3003), frm=SALAH, mid=60)
    task = only_task()
    topic = int(task['thread_ts'])
    feed(message('and per year?', chat=private(3003), frm=SALAH, mid=61, message_thread_id=topic))
    api.calls.clear()
    api.fail['editMessageText'] = [api_error(400, 'Bad Request: message to edit not found')]
    feed(
        {
            'update_id': 78,
            'edited_message': {
                'message_id': 61,
                'date': 1,
                'edit_date': 2,
                'chat': private(3003),
                'from': SALAH,
                'message_thread_id': topic,
                'text': 'and per month?',
            },
        }
    )
    assert [b for b in copies(api, task) if 'per month' in b]  # posted again, as the copy was gone
    assert task['mirror']['copies']['61']['state'] == 'edited'
    assert chat.gone(OWNER, 'Bad Request: message to edit not found') and not chat.gone(OWNER, 'Too Many Requests')


def test_the_owner_talking_in_the_private_topic_is_not_sent_to_the_colleague(api, agent):
    say('Please summarise the invoices', chat=private(3003), frm=SALAH, mid=60)
    task = only_task()
    private_topic = int(task['case']['private']['ts'])
    machine.end_turn(task, 'answered')  # while a turn runs, the owner's words queue
    api.calls.clear()
    say('be careful with this one', message_thread_id=private_topic)
    assert not sent(api, 3003)  # nothing reached the colleague
    assert not any('be careful' in b for b in copies(api, task))  # nor the copy of their thread
    assert any('be careful' in i.get('text', '') for i in ledger.items(task))  # the agent got it, from the owner
    assert machine.running(task) and agent.sent and 'be careful' in agent.sent[-1][1]


def test_a_colleague_tagging_the_bot_in_a_group_is_a_case_with_a_reply_chain_in_the_group(api, agent):
    join_group(api, GROUP)
    mid = say(f'{BOT} what is the build status?', chat=GROUP, frm=SALAH, mid=700)
    task = only_task()
    assert (task['channel'], task['thread_ts']) == (str(GROUP['id']), str(mid))
    # the colleague's side is a reply chain in the group; the owner's two topics are in their own chat
    assert [t[:2] for t in topics(api)] == [(1001, '📋 Salah'), (1001, '🔒 Salah')]
    assert task['case']['copy']['ch'] == OWNER
    [line] = [b for b in copies(api, task) if 'build status' in b]
    assert line.startswith('**Salah**') and 'Team' in line  # where: the group's name
    # their follow-up in the chain reaches the copy
    api.calls.clear()
    feed(message(f'{BOT} and the deploy?', chat=GROUP, frm=SALAH, mid=701, reply_to_message={'message_id': mid}))
    assert any('and the deploy?' in b for b in copies(api, task))


def test_the_copy_of_a_thread_the_bot_cannot_read_back_is_skipped_not_deleted(api, agent):
    say('Hi there', chat=private(3003), frm=SALAH, mid=60)
    task = only_task()
    state.state['tasks'][state.key_of(task)] = task
    # the log lost the thread: nothing to compare with, so no copy is called deleted
    tg._logs.clear()
    mirror.sync(task)
    assert all(c['state'] == 'copied' for c in task['mirror']['copies'].values())


def test_a_busy_group_does_not_push_a_live_cases_root_out_of_the_log_nor_make_its_copy_deleted(api, agent):
    join_group(api, GROUP)
    mid = say(f'{BOT} what is the build status?', chat=GROUP, frm=SALAH, mid=700)
    task = only_task()
    state.state['tasks'][state.key_of(task)] = task
    other = user(4004, 'Omar')
    for i in range(tg.LOG_PER_THREAD + 50):  # unrelated chatter in the same group's top-level log
        feed(message(f'lunch {i}?', chat=GROUP, frm=other, mid=1000 + i))
    assert not chat.knows_deletions(str(GROUP['id']))
    mirror.sync(task)
    assert task['mirror']['copies'][str(mid)]['state'] == 'copied'
    assert str(mid) in {m['ts'] for m in tg.replies(str(GROUP['id']), str(mid)) or []}  # the root was never evicted


def test_the_head_of_a_case_topic_is_edited_where_it_was_posted(api, agent):
    say('Hi there', chat=private(3003), frm=SALAH, mid=60)
    task = only_task()
    case = task['case']
    # the case's heads were posted into topics: an edit of "the thread" (the topic id) must hit the head message
    api.calls.clear()
    assert chat.update(case['private']['ch'], case['private']['ts'], 'new head')
    [edit] = api.of('editMessageText')
    assert edit['message_id'] not in (int(case['private']['ts']), int(case['copy']['ts']))
    assert 'new head' in body(edit)
