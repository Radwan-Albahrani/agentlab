"""Scenario 11: a PR review asked for in Telegram (the GitHub side is the fake from tests/test_reviews.py)."""

import json
import os

import pytest
from conftest import GROUP, OWNER, body, everything, feed, join_group, say, sent, set_settings, topic_of
from fake_github import REPO, FakeGitHub
from fake_telegram import api_error, message, private

from bot import config, outbox, reviews, state, t3

BOT = '@companion_bot'
LINK = f'https://github.com/{REPO}/pull/5922'


@pytest.fixture
def gh(monkeypatch):
    fake = FakeGitHub()
    monkeypatch.setattr(reviews, 'app', lambda: fake)
    return fake


@pytest.fixture
def told(monkeypatch):
    log = []
    monkeypatch.setattr(
        t3,
        'start_thread',
        lambda project, title, message, fast=False: log.append((project, title, message)) or ('T_REV', ''),
    )
    monkeypatch.setattr(t3, 'agent_up', lambda: True)
    monkeypatch.setattr(t3, 'run_error', lambda tid: '')
    monkeypatch.setattr(t3, 'busy', lambda tid: False)
    monkeypatch.setattr(t3, 'waiting_question', lambda tid: False)
    monkeypatch.setattr(t3, 'send', lambda tid, msg: log.append(('send', tid, msg)) or {'ok': True})
    return log


def test_a_pr_link_in_the_private_chat_opens_a_topic_with_the_batch_card(api, gh, told):
    say(f'{BOT} {LINK}')
    [topic] = api.of('createForumTopic')
    assert topic['chat_id'] == int(OWNER) and 'app#5922' in topic['name']
    tid = int(topic_of(api))
    [(m, card)] = [(m, p) for m, p in sent(api)]
    assert m == 'sendRichMessage' and card['message_thread_id'] == tid
    assert 'Reviewing 1 pull request' in body(card) and '[#5922](https://github.com/' in body(card)
    assert api.of('setMessageReaction')  # the 👀 on the request
    # the queue starts the review: the lead chat is told about the PR and the card is edited in place
    api.calls.clear()
    reviews.tick()
    [(project, title, _brief)] = told
    assert project == '/workspace' and title.startswith('Review app#5922')
    [task] = state.state['tasks'].values()
    assert (task['channel'], task['thread_ts']) == (OWNER, str(tid)) and task['review']['number'] == 5922
    assert api.of('editMessageText') and not api.of('createForumTopic')
    assert all(p['chat_id'] == int(OWNER) for p in api.of('editMessageText'))


def test_the_finished_review_is_a_reply_in_the_topic_and_the_card_settles(api, gh, told, monkeypatch):
    say(f'{BOT} review {LINK}')
    reviews.tick()
    [task] = state.state['tasks'].values()
    tid = int(task['thread_ts'])
    box = os.path.join(outbox.OUTBOX, task['outbox'])
    review = {
        'head': 'a' * 40,
        'findings': [
            {
                'title': 'Retry duplicates the charge',
                'severity': 'blocking',
                'lane': 'correctness',
                'path': 'api/f.py',
                'line': 12,
                'start_line': 11,
                'body': 'When the call times out the retry charges again.',
            }
        ],
    }
    with open(os.path.join(box, 'review.json'), 'w') as f:
        json.dump(review, f)
    api.calls.clear()
    outbox.tick(task)
    reviews.tick()
    assert any(c[1].endswith('/reviews') for c in gh.calls)  # published on GitHub
    replies = [p for m, p in sent(api)]
    assert replies and all(p['message_thread_id'] == tid for p in replies)
    assert f'Review of {REPO}#5922: changes requested' in body(replies[-1]) or 'changes requested' in everything(api)
    card = list(api.of('editMessageText'))[-1]
    assert 'changes requested' in body(card) and card['chat_id'] == int(OWNER)
    assert task['review']['summary'].startswith('1 new finding (1 blocking)')


def test_a_reply_in_the_review_topic_reaches_the_lead_chat(api, gh, told):
    say(f'{BOT} {LINK}')
    reviews.tick()
    tid = int(topic_of(api))
    api.calls.clear()
    feed(message('focus on the retry path', chat=private(), message_thread_id=tid))
    assert told[-1][0] == 'send' and 'focus on the retry path' in told[-1][2]  # one review here: no "which one?"
    assert not api.of('createForumTopic')


def test_a_second_review_joins_the_running_batch(api, gh, told):
    say(f'{BOT} {LINK}')
    reviews.tick()
    api.calls.clear()
    say(f'{BOT} https://github.com/{REPO}/pull/5923')
    [_topic] = api.of('createForumTopic')  # its own topic for the new message, with a pointer to the batch
    assert any('Added app#5923' in body(p) and 't.me/' in body(p) for m, p in sent(api))
    card = state.state['review_batch']
    assert len(card['prs']) == 2


def test_a_review_in_a_group_is_a_reply_chain(api, gh, told):
    join_group(api, GROUP)
    mid = say(f'{BOT} review {LINK}', chat=GROUP)
    assert not api.of('createForumTopic')
    [(_m, card)] = sent(api)
    assert card['chat_id'] == GROUP['id'] and card['reply_parameters']['message_id'] == mid
    reviews.tick()
    [task] = state.state['tasks'].values()
    assert (task['channel'], task['thread_ts']) == (str(GROUP['id']), str(mid))


def test_a_repo_the_app_cannot_see_is_refused_in_the_chat(api, gh, told):
    say(f'{BOT} review https://github.com/other/repo/pull/1')
    assert "I can't see other/repo" in everything(api) and not state.state.get('review_queue')


def test_other_requests_that_mention_a_pr_stay_tasks(api, gh, told):
    say(f'{BOT} fix the failing test in {LINK}')
    assert not state.state.get('review_queue') and len(state.state['tasks']) == 1
    assert 'fix the failing test' in told[0][2]


def finish_clean(task):
    box = os.path.join(outbox.OUTBOX, task['outbox'])
    with open(os.path.join(box, 'review.json'), 'w') as f:
        json.dump(
            {
                'head': 'a' * 40,
                'findings': [{'title': 'Nit', 'severity': 'nit', 'body': 'x', 'path': 'api/g.py', 'line': 3}],
            },
            f,
        )
    outbox.tick(task)
    reviews.tick()


def test_the_author_is_told_in_a_dm_only_when_they_have_started_the_bot(api, gh, told):
    join_group(api, GROUP)
    say('hi', chat=GROUP, frm={'id': 4004, 'is_bot': False, 'first_name': 'Ali'})  # known, but never wrote to the bot
    set_settings({'github_people': [{'github': 'Sam-Albahrani', 'slack': '4004'}]})
    say(f'{BOT} {LINK}')
    reviews.tick()
    [task] = state.state['tasks'].values()
    api.fail['getChat'] = [api_error(400, 'Bad Request: chat not found')]
    api.calls.clear()
    finish_clean(task)  # must not raise; nobody is messaged
    assert not [1 for m, p in sent(api) if p['chat_id'] == 4004]
    assert task['review']['summary']
    # once Ali has started the bot, the next reviewed commit reaches him
    say('/start', chat=private(4004), frm={'id': 4004, 'is_bot': False, 'first_name': 'Ali'})
    state.state['authors_told'].clear()
    api.calls.clear()
    reviews._tell_author(task['review'] | {'summary': 'x'}, 'changes', 'https://github.com/review/1')
    [(_m, dm)] = [(m, p) for m, p in sent(api) if p['chat_id'] == 4004]
    assert 'reviewed your pull request' in body(dm) and 'tg://' not in body(dm)


# --- who may ask: Telegram has no workspace to tell "the team", so 'team' (the hub's default) means 'access' -----------


@pytest.mark.parametrize('setting', ['team', 'access'])
def test_a_stored_or_default_team_setting_lets_only_people_with_access_ask_for_reviews(api, gh, told, setting):
    colleague = {'id': 3003, 'is_bot': False, 'first_name': 'Salah'}
    set_settings({'review_requests': setting, 'access': ['3003']})
    say(f'{BOT} {LINK}', chat=private(3003), frm=colleague)
    assert state.state['review_queue'] and not told  # queued for the batch
    stranger = {'id': 2002, 'is_bot': False, 'first_name': 'Mallory'}
    state.state.pop('review_queue')
    api.calls.clear()
    say(f'{BOT} {LINK}', chat=private(2002), frm=stranger)
    assert not state.state.get('review_queue')
    [(_m, refusal)] = sent(api)
    assert refusal['chat_id'] == 2002 and 'only take tasks from my owner' in body(refusal)
    assert 'review a pull request' not in body(refusal)  # not offered to someone who may not ask


def test_the_default_setting_is_people_with_access_here(api, gh, told):
    assert config.COMP.setting('review_requests') == 'access'  # nothing stored: no Slack-only 'team' default
    [field] = [f for f in config.SCHEMA if f['key'] == 'review_requests']
    assert [o['value'] for o in field['options']] == ['access', 'off']
    stranger = {'id': 2002, 'is_bot': False, 'first_name': 'Mallory'}
    say(f'{BOT} {LINK}', chat=private(2002), frm=stranger)
    assert not state.state.get('review_queue') and not told
