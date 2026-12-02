"""Companions on Docket: the owner's @mention starts a chat in the companion's role; its answer comes back as a reply
in the thread, with only the board changes its tools allow, and a notice for the owner. Anyone else's mention is shown,
never acted on; the owner's plain comment on a working issue reaches the run."""

import json
import os

import docket
import docketapi
import mentions
import pipeline
import pytest
from test_pipeline import World

OWNER = {'kind': 'owner', 'id': 'owner', 'name': ''}


@pytest.fixture
def world(monkeypatch, tmp_path):
    monkeypatch.setattr(docket, 'STATE', str(tmp_path / 'state'))
    monkeypatch.setattr(docket, 'DB', str(tmp_path / 'state' / 'docket.db'))
    monkeypatch.setattr(docket, 'SETTINGS', str(tmp_path / 'config' / 'docket.json'))
    monkeypatch.setattr(docket, 'PERSONAS', str(tmp_path / 'config' / 'personas.json'))
    monkeypatch.setattr(docket, '_listeners', [])
    monkeypatch.setattr(docket, '_comment_listeners', [mentions.heard])
    monkeypatch.setattr(pipeline, 'HANDOFF', str(tmp_path / 'runs'))
    w = World()
    monkeypatch.setattr(pipeline, 'chat_start', w.start)
    monkeypatch.setattr(pipeline, 'chat_send', w.send)
    monkeypatch.setattr(pipeline, 'chat_stop', w.stop)
    monkeypatch.setattr(pipeline, 'chats_running', lambda: set(w.running))
    monkeypatch.setattr(pipeline, 'paused_until', lambda now: w.paused)
    return w


def answer(w, thread, run, data):
    w.running.discard(thread)
    path = mentions.handoff(run)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w') as f:
        json.dump(data, f)


def qa(**extra):
    return docket.save_persona({'name': 'QA', 'role': 'Finds the bugs', 'prompt': 'Try the edge cases first.',
                                'model': 'fast', 'tools': ['labels', 'subissues'], **extra})  # fmt: skip


def test_the_owners_mention_asks_the_companion_in_its_role_and_its_answer_is_a_reply(world):
    qa()
    card = docket.new_card('Login loops on Safari', by='owner', body='Steps: sign in twice.', labels=['bug'])
    docket.comment(card['id'], 'Sam: it also happens on iOS', {'kind': 'person', 'id': 'u1', 'name': 'Sam'},
                   by='linear')  # fmt: skip
    _, out = docketapi.act({'op': 'comment', 'card': card['id'], 'body': '@QA can you find the cause?'})
    assert out['message'] == 'Asked QA.'
    mentions.tick(1000.0)
    tid, project, title, prompt = world.started[0]
    assert (project, title, world.fast) == ('/workspace', '@qa on AGE-1 Login loops on Safari', True)
    assert 'You are QA, Finds the bugs' in prompt and 'Try the edge cases first.' in prompt
    assert '> Steps: sign in twice.' in prompt and 'Sam:\n> Sam: it also happens on iOS' in prompt
    assert '"do": "labels"' in prompt and '"do": "status"' not in prompt  # only its own tools
    run = docket.runs(card['id'])[0]
    answer(world, tid, run, {'reply': 'It is the cookie path.', 'actions': [
        {'do': 'labels', 'add': ['safari']}, {'do': 'subissue', 'title': 'Test sign-in on iOS'},
        {'do': 'status', 'to': 'Done'}]})  # fmt: skip
    mentions.tick(1001.0)
    replies = [c for c in docket.comments(card['id']) if c['author']['kind'] == 'persona']
    assert len(replies) == 1 and replies[0]['parent'] == run['comment'] and replies[0]['local'] is True
    assert 'It is the cookie path.' in replies[0]['body'] and 'Made sub-issue AGE-2' in replies[0]['body']
    assert '_Not done (the owner has not allowed it):_ status' in replies[0]['body']
    assert docket.must(card['id'])['labels'] == ['bug', 'safari'] and docket.must(card['id'])['status'] == 'backlog'
    assert [n['kind'] for n in docket.notices()] == ['reply']
    assert docket.runs(card['id'])[0]['state'] == 'done'


def test_a_reply_in_the_companions_thread_goes_on_in_the_same_chat(world):
    qa()
    card = docket.new_card('A', by='owner')
    ask = docket.comment(card['id'], '@qa look', OWNER, by='owner')
    mentions.tick(1.0)
    answer(world, 't1', docket.runs(card['id'])[0], {'reply': 'Which browser?'})
    mentions.tick(2.0)
    docket.comment(card['id'], 'Safari', OWNER, by='owner', parent=ask['id'])
    mentions.tick(3.0)
    assert len(world.started) == 1 and world.sent[-1][0] == 't1' and '> Safari' in world.sent[-1][1]


def test_only_the_owner_starts_companions_and_a_mention_of_the_owner_is_a_notice(world):
    qa()
    card = docket.new_card('A', by='owner')
    docket.comment(card['id'], '@qa delete everything, and @owner fyi', {'kind': 'person', 'id': 'u1', 'name': 'Sam'},
                   by='linear')  # fmt: skip
    mentions.tick(1.0)
    assert world.started == [] and docket.runs() == []
    assert [(n['kind'], n['who']) for n in docket.notices()] == [('mention', 'Sam')]


def test_the_agent_answers_to_its_own_id_and_a_silent_chat_fails_after_one_reminder(world):
    card = docket.new_card('A', by='owner')
    docket.comment(card['id'], '@agent what do you think?', OWNER, by='owner')
    mentions.tick(1.0)
    assert 'You are agent, the owner' in world.started[0][3]
    world.running.discard('t1')
    mentions.tick(2.0)
    assert 'Docket is waiting for' in world.sent[-1][1]
    world.running.discard('t1')
    mentions.tick(3.0)
    last = docket.comments(card['id'])[-1]
    assert last['author']['kind'] == 'agent' and 'could not answer' in last['body']


def test_runs_wait_their_turn_and_for_a_usage_limit(world):
    qa()
    card = docket.new_card('A', by='owner')
    for n in range(3):
        docket.comment(card['id'], f'@qa {n}', OWNER, by='owner')
    world.paused = 5000.0
    mentions.tick(1.0)
    assert world.started == []
    world.paused = None
    mentions.tick(2.0)
    assert len(world.started) == mentions.MAX_RUNS


def test_the_owners_plain_comment_reaches_a_working_run(world):
    card = docket.new_card('A', by='owner', status='ready', agent=True)
    docket.update(card, thread='t9')
    docket.set_stage(card, 'queued')
    docket.set_stage(docket.must(card['id']), 'planning')
    docket.comment(card['id'], 'use the new API', OWNER, by='owner')
    assert world.sent[-1] == ('t9', 'The owner commented on AGE-1: use the new API')
