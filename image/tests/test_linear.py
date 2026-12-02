import os
import stat
import time

import docket
import docketapi
import linear
import mentions
import pytest
from fake_linear import OWNER, SAM, FakeLinear


@pytest.fixture
def lin(monkeypatch, tmp_path):
    monkeypatch.setattr(docket, 'STATE', str(tmp_path / 'state'))
    monkeypatch.setattr(docket, 'DB', str(tmp_path / 'state' / 'docket.db'))
    monkeypatch.setattr(docket, 'SETTINGS', str(tmp_path / 'config' / 'docket.json'))
    monkeypatch.setattr(docket, '_listeners', [linear.queue])
    monkeypatch.setattr(linear, 'KEY', str(tmp_path / 'config' / 'linear-key'))
    monkeypatch.setattr(linear, 'SYNC', str(tmp_path / 'state' / 'linear-sync.json'))
    monkeypatch.setattr(docket, '_comment_listeners', [linear.queue_comment, mentions.heard])
    fake = FakeLinear(time.time() - 3600)
    monkeypatch.setattr(linear, 'post', fake.post)
    linear.save_key('lin_api_test')
    docket.set_settings({'linear_team': 'ENG'})
    return fake


class Clock:
    def __init__(self):
        self.now = time.time()

    def __call__(self, seconds=linear.PULL_S):
        self.now += seconds
        return self.now


def beat(clock, busy=True):
    linear.tick(clock(), busy)


def card_of(fake_issue):
    return docket.by_linear(fake_issue['id'])


def test_without_a_key_nothing_is_called_and_the_key_is_saved_private_and_never_shown(lin, tmp_path):
    os.remove(linear.KEY)
    linear.tick(time.time())
    assert lin.calls == [] and linear.status()['state'] == 'off'
    assert linear.save_key(' lin_api_abc ') == 'Saved. Docket syncs with Linear within a minute.'
    assert stat.S_IMODE(os.stat(linear.KEY).st_mode) == 0o600 and linear.key() == 'lin_api_abc'
    assert 'lin_api_abc' not in str(docketapi.view())
    with pytest.raises(docket.DocketError):
        linear.save_key('two words')
    linear.save_key('')
    assert not os.path.exists(linear.KEY)


def test_without_a_team_it_only_lists_the_teams_for_the_picker(lin):
    docket.set_settings({'linear_team': ''})
    linear.tick(time.time())
    assert lin.ops() == ['Viewer']
    assert linear.status()['state'] == 'setup' and linear.status()['teams'] == [{'key': 'ENG', 'name': 'Engineering'}]


def test_issues_assigned_to_the_owner_come_in_and_the_label_assigns_them_to_the_agent(lin):
    mine = lin.add('Fix login', labels=['agent'], priority=2, description='Steps')
    review = lin.add('Polish', state='s-review')
    sams = lin.add('From Sam', creator=SAM, state='s-backlog')
    lin.add('Not mine', assignee=SAM, creator=SAM)
    lin.add('Already done', state='s-done')
    beat(Clock())
    c = card_of(mine)
    assert (c['title'], c['body'], c['priority'], c['status'], c['agent'], c['origin']) == (
        'Fix login',
        'Steps',
        2,
        'ready',
        True,
        'linear',
    )
    assert (c['linear_key'], c['linear_branch'].startswith('owner/eng-'), c['labels']) == (
        mine['identifier'],
        True,
        [],  # the agent's label is the agent flag, not one of the issue's labels
    )
    assert card_of(review)['status'] == 'review' and card_of(review)['agent'] is False
    assert (card_of(sams)['author_owner'], card_of(sams)['author']) == (False, 'Sam')
    assert len(docket.cards()) == 3
    assert 'LabelCreate' not in lin.ops()  # the team has the agent's label already


def test_a_move_on_the_hub_goes_to_linear_once_and_its_echo_changes_nothing(lin):
    clock = Clock()
    issue = lin.add('Fix login')
    beat(clock)
    c = card_of(issue)
    docket.move(c['id'], 'working', 'owner')
    assert docket.must(c['id'])['pending']['status'][0] == 'working'
    beat(clock)
    assert lin.issues[issue['id']]['state']['id'] == 's-progress'
    assert docket.must(c['id'])['pending'] == {}
    beat(clock)
    beat(clock)
    assert [e['kind'] for e in docket.history(c['id'])].count('moved') == 1
    assert sum(op == 'IssueUpdate' for op in lin.ops()) == 1
    assert 'LabelCreate' in lin.ops()  # no label named after the agent yet: made for the team


def test_assigning_on_the_hub_adds_the_label_and_removing_it_in_linear_unassigns(lin):
    clock = Clock()
    issue = lin.add('Fix login')
    beat(clock)
    docket.assign(card_of(issue)['id'], True, 'owner')
    beat(clock)
    assert [lb['name'] for lb in lin.issues[issue['id']]['labels']['nodes']] == ['agent']
    lin.change(issue['id'], labels=[])
    beat(clock)
    assert card_of(issue)['agent'] is False


def test_both_sides_changed_the_title_linear_wins_when_it_is_newer_and_ours_is_logged_as_replaced(lin):
    clock = Clock()
    issue = lin.add('Fix login')
    beat(clock)
    c = card_of(issue)
    lin.fail = [('IssueUpdate', 503, [{'message': 'down'}], None)] * 2  # our push does not get through
    docket.edit(c['id'], {'title': 'Fix the login page'}, 'owner')
    beat(clock)
    lin.change(issue['id'], title='Login: fix redirect')  # someone renames it in Linear after our edit
    lin.issues[issue['id']]['updatedAt'] = linear._stamp(time.time() + 5)
    linear.tick(clock(200))
    c = docket.must(c['id'])
    assert c['title'] == 'Login: fix redirect' and 'title' not in c['pending']
    assert any(e['kind'] == 'conflict' and 'replaced by Linear' in e['detail'] for e in docket.history(c['id']))


def test_rate_limits_wait_retry_after_server_errors_back_off_then_say_not_synced_and_retry_starts_over(lin):
    clock = Clock()
    issue = lin.add('Fix login')
    beat(clock)
    c = card_of(issue)
    docket.edit(c['id'], {'priority': 1}, 'owner')
    lin.fail = [('IssueUpdate', 429, [{'message': 'slow down', 'extensions': {'code': 'RATELIMITED'}}], 90)]
    at = clock()
    linear.tick(at)
    assert linear._sync()['wait_until'] == at + 90 and docket.must(c['id'])['sync']['state'] == 'ok'
    calls = len(lin.calls)
    linear.tick(at + 30)
    assert len(lin.calls) == calls  # still waiting
    lin.fail = [('IssueUpdate', 502, None, None)] * 3
    t = at + 91
    for _ in range(3):
        linear.tick(t)
        t = docket.must(c['id'])['sync']['next']
    c = docket.must(c['id'])
    assert c['sync']['state'] == 'error' and c['sync']['note'].startswith('Linear: not synced')
    assert docket.shown(c)['waits_on'] == 'stuck'
    linear.retry(c['id'])
    linear.tick(t + 1)
    assert lin.issues[issue['id']]['priority'] == 1 and docket.must(c['id'])['sync']['state'] == 'ok'


def test_a_refused_change_is_dropped_and_logged_on_the_card(lin):
    clock = Clock()
    issue = lin.add('Fix login')
    beat(clock)
    c = card_of(issue)
    docket.edit(c['id'], {'priority': 3}, 'owner')
    lin.fail = [
        ('IssueUpdate', 400, [{'message': 'priority is invalid', 'extensions': {'code': 'INVALID_INPUT'}}], None)
    ]
    beat(clock)
    c = docket.must(c['id'])
    assert c['pending'] == {} and 'priority is invalid' in c['sync']['note']
    assert any('Linear refused it' in e['detail'] for e in docket.history(c['id']))


def test_a_card_made_with_also_in_linear_is_created_once_even_when_the_answer_is_lost(lin):
    clock = Clock()
    beat(clock)
    card = docket.new_card('New idea', by='owner', status='ready', linear_wanted=True, agent=True)
    real_post = lin.post

    def lost_answer(body):  # Linear makes the issue but the answer never arrives
        if 'IssueCreate' in body['query'] and not lin.issues:
            real_post(body)
            return 0, {'errors': [{'message': 'connection reset'}]}, None
        return real_post(body)

    linear.post = lost_answer
    s, at = linear._sync(), clock()
    linear.push(s, at)
    assert len(lin.issues) == 1 and docket.must(card['id'])['linear_id'] == ''
    linear.push(s, docket.must(card['id'])['sync']['next'] + 1)  # the retry finds the issue its first try made
    beat(clock)
    beat(clock)
    assert len(lin.issues) == 1 and lin.ops().count('IssueCreate') == 2
    c = docket.must(card['id'])
    assert c['linear_id'] == card['id'] and c['linear_key'].startswith('ENG-') and c['pending'] == {}
    issue = lin.issues[card['id']]
    assert (issue['state']['id'], [lb['name'] for lb in issue['labels']['nodes']]) == ('s-todo', ['agent'])


def test_a_pull_that_sees_the_issue_first_links_the_card_and_never_creates_it_again(lin):
    clock = Clock()
    beat(clock)
    card = docket.new_card('New idea', by='owner', status='ready', linear_wanted=True)
    lin.add('New idea', id=card['id'])  # made by a create whose answer was lost
    linear.pull(linear._sync(), clock())
    beat(clock)
    assert len(lin.issues) == 1 and 'IssueCreate' not in lin.ops()
    assert docket.must(card['id'])['pending'] == {}


def test_pages_of_issues_are_all_read(lin):
    for n in range(120):
        lin.add(f'Issue {n}')
    beat(Clock())
    assert len(docket.cards()) == 120 and lin.ops().count('Issues') == 3


def test_archived_or_reassigned_in_linear_archives_the_card_and_archiving_here_cancels_it_there(lin):
    clock = Clock()
    a, b, c = lin.add('A'), lin.add('B', creator=SAM), lin.add('C')
    beat(clock)
    lin.change(a['id'], archivedAt=linear._stamp(time.time()))
    lin.change(b['id'], assignee=SAM)
    beat(clock)
    assert card_of(a)['archived'] and card_of(b)['archived'] and not card_of(c)['archived']
    docket.archive(card_of(c)['id'], 'owner')
    beat(clock)
    assert lin.issues[c['id']]['state']['id'] == 's-canceled' and lin.issues[c['id']]['archivedAt'] is None


def test_linear_moving_a_running_card_ahead_is_logged_and_a_move_back_stops_the_run(lin):
    clock = Clock()
    issue = lin.add('Fix login', labels=['agent'])
    beat(clock)
    c = card_of(issue)
    docket.set_stage(c, 'queued')
    lin.change(issue['id'], state='s-done')  # Linear's GitHub automation, say
    beat(clock)
    assert docket.must(c['id'])['stage'] == 'queued'
    lin.change(issue['id'], state='s-backlog')  # a person in Linear
    beat(clock)
    c = docket.must(c['id'])
    assert (c['status'], c['stage']) == ('backlog', 'stopped')


def test_linear_comments_land_in_the_thread_with_their_authors_and_replies(lin):
    clock = Clock()
    issue = lin.add('Fix login', labels=['agent'])
    beat(clock)
    c = card_of(issue)
    lin.now = time.time()  # written just now: a mention in it is acted on
    first = lin.comment(issue['id'], OWNER, 'use the new API')
    lin.comment(issue['id'], SAM, f'agreed, {OWNER["url"]}', parent=first['id'])
    beat(clock)
    got = docket.comments(c['id'])
    assert [(x['author']['kind'], x['body']) for x in got] == [('owner', 'use the new API'),
                                                              ('person', 'agreed, @owner')]  # fmt: skip
    assert got[1]['parent'] == got[0]['id'] and got[1]['author']['name'] == 'Sam'
    assert [n['kind'] for n in docket.notices()] == ['mention']  # Sam mentioned the owner: a notice, nothing else


def test_statuses_map_to_linears_workflow_states_by_type_and_name():
    states = FakeLinear(0).states
    assert {st['id']: linear.state_for(st['id'], states) for st in docket.statuses()} == {
        'backlog': 's-backlog', 'ready': 's-todo', 'working': 's-progress', 'review': 's-review',
        'done': 's-done', 'canceled': 's-canceled',
    }  # fmt: skip
    plain = [s for s in states if s['id'] != 's-review']
    assert linear.state_for('review', plain) == 's-progress'
    assert linear.status_for({'id': 's-progress', 'type': 'started'}, plain, 'review') == 'review'
    assert linear.status_for({'id': 's-progress', 'type': 'started'}, plain, 'ready') == 'working'
    assert linear.status_for({'id': 's-triage', 'type': 'triage'}, states, '') == 'backlog'


def test_a_run_shows_on_its_issue_as_one_attachment_and_the_fixed_status_comments(lin):
    clock = Clock()
    issue = lin.add('Fix login', labels=['agent'])
    beat(clock)
    c = card_of(issue)
    docket.set_stage(c, 'queued')
    beat(clock)
    beat(clock)
    docket.set_stage(docket.must(c['id']), 'planning')
    docket.update(docket.must(c['id']), pr='acme/app#12')
    beat(clock)
    assert [a['subtitle'] for a in lin.attachments] == ['Planning · PR #12']  # rewritten in place, never twice
    assert lin.ops().count('AttachmentCreate') == 2
    linear.status_comment(docket.must(c['id']), 'started')
    beat(clock)
    assert lin.comments[-1]['body'] == 'agent started on this (Docket).'
    docket.set_settings({'linear_comments': False})
    linear.status_comment(docket.must(c['id']), 'merged')
    beat(clock)
    assert len(lin.comments) == 1
    assert [x['body'] for x in docket.comments(c['id'])][-1] == 'Merged: acme/app#12'  # in Docket all the same
