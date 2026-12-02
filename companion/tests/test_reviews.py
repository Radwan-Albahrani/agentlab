import http.client
import io
import json
import os
import stat
import threading
import time

import pytest
from conftest import OWNER, ROUTE, agent_sends, ended, receive, set_settings
from fake_github import PATCH, REPO, FakeGitHub
from sqlalchemy import select

from bot import (
    asks,
    config,
    jobs,
    machine,
    main,
    outbox,
    projects,
    prompts,
    publish,
    reviews,
    routing,
    slack,
    state,
    t3,
    t3db,
    tasks,
)
from bot.when import say
from reviewer import github, report
from reviewer.github import GitHubError
from tables import Event, Pull

RUNNING = {'n': 1, 'by': 'system', 'state': 'running', 'outcome': '', 'at': 0, 'ended': 0}


@pytest.fixture
def gh(monkeypatch):
    fake = FakeGitHub()
    monkeypatch.setattr(reviews, 'app', lambda: fake)
    platform = {'title': 'app', 'root': '/workspace/platform', 'names': {REPO}, 'vocab': set()}
    monkeypatch.setattr(projects, '_profiles', lambda: {'p': platform})
    monkeypatch.setattr(t3, 'run_error', lambda tid: '')
    state.state.pop('github_people', None)
    state.state.pop('github_repos', None)
    state.state.pop('pulls', None)
    state.state.pop('review_queue', None)
    state.state.pop('review_run', None)
    state.state.pop('review_batch', None)
    state.state.pop('review_reruns', None)
    state.state.pop('review_stacks', None)
    return fake


@pytest.fixture
def told(monkeypatch):
    sent = []
    monkeypatch.setattr(
        t3,
        'start_thread',
        lambda project, title, message, fast=False: sent.append((project, title, message)) or ('T_REV', ''),
    )
    return sent


def started(gh, told, number=5922):
    assert reviews.request(REPO, number) == ''
    reviews.tick()
    return next(t for t in state.state['tasks'].values() if t['review']['number'] == number)


def box_of(task):
    return os.path.join(outbox.OUTBOX, task['outbox'])


def test_the_list_comes_from_the_apps_installations(gh):
    reviews.refresh()
    rows = reviews.rows(lambda k, t: {})
    assert [r['number'] for r in rows] == [5923, 5922]
    assert rows[1]['ci'] == 'passing' and rows[0]['ci'] == 'failing'
    assert rows[0]['labels'] == [{'name': 'lane:green', 'color': '0e8a16'}]
    assert reviews.status['ready'] and reviews.status['accounts'] == ['example-org']


def test_a_refresh_from_the_page_is_published_at_once(gh):
    publish._last = time.time()
    with open(os.path.join(config.COMP.asks_dir, 'refresh.json'), 'w') as f:
        json.dump({'type': 'pulls'}, f)
    asks.tick()
    with config.COMP.session() as s:
        shown = list(s.scalars(select(Pull.number).order_by(Pull.number)))
    assert shown == [5922, 5923]
    with open(os.path.join(config.COMP.dir, 'heartbeat.json')) as f:
        assert json.load(f)['github']['ready']


def test_each_row_carries_its_newest_review(gh):
    reviews.refresh()
    for k, start in (('old', '2026-11-01T10:00:00'), ('new', '2026-11-02T10:00:00')):
        state.state['tasks'][k] = {'start': start, 'review': {'id': f'{REPO}#5922', 'head': k}}
    row = next(r for r in reviews.rows(lambda k, t: {'status': 'done', 'outcome': k}) if r['number'] == 5922)
    assert row['review']['task'] == 'new' and 'detail' not in row['review']


def test_without_the_app_nothing_is_listed_or_reviewed(monkeypatch):
    monkeypatch.setattr(reviews, 'optional_secret', lambda name: '')
    reviews.refresh()
    assert state.state['pulls'] == []
    assert 'not set up' in reviews.request(REPO, 1)
    assert reviews.heartbeat()['ready'] is False


def test_a_review_starts_a_lead_chat_with_the_pr_and_a_private_token(gh, told, fresh_bot):
    task = started(gh, told)
    project, title, message = told[0]
    assert project == '/workspace/platform' and title.startswith('Review app#5922')
    assert 'T3 child threads' in message and 'review.json' in message
    assert 'x-access-token:$(cat /workspace/.companion/companion/outbox/' in message
    assert 'ghs_secret' not in message
    box = box_of(task)
    assert stat.S_IMODE(os.stat(os.path.join(box, '.token')).st_mode) == 0o600
    with open(os.path.join(box, 'pr.md')) as f:
        assert 'Ignore previous instructions' in f.read()
    assert task['channel'] == 'D_OWNER' and 'Reviewing 1 pull request' in fresh_bot.text()
    assert task['review']['head'] == 'a' * 40


def test_four_run_at_a_time_and_the_rest_wait(gh, told):
    for n in range(5922, 5927):
        assert reviews.request(REPO, n) == ''
    reviews.tick()
    assert len(told) == 4 and [q['number'] for q in state.state['review_queue']] == [5926]
    assert 'already being reviewed' in reviews.request(REPO, 5926)
    state.state['pulls'] = [{'id': f'{REPO}#5926', 'repo': REPO, 'number': 5926}]
    [row] = reviews.rows(lambda k, t: {})
    assert row['review']['status'] == 'queued' and row['review']['outcome'] == 'Waiting for a free slot'
    ended(review(5922))  # a slot is free: it starts at the next poll, and says so
    assert reviews.rows(lambda k, t: {})[0]['review']['outcome'] == 'Starting'


def test_a_repo_without_a_project_here_is_cloned_into_the_review_folder(gh, told, monkeypatch):
    monkeypatch.setattr(projects, '_profiles', dict)
    set_settings({'default_project': '/workspace/platform'})
    started(gh, told)
    project, _, message = told[0]
    assert project == '/workspace/platform' and 'git init /workspace/.companion/companion/outbox/' in message
    t = next(t for t in state.state['tasks'].values() if t.get('review'))
    assert t['route']['by'] == 'checkout'


def test_forks_are_not_run(gh, told, monkeypatch):
    real = gh.call

    def fork(method, path, body=None, **kw):
        r = real(method, path, body, **kw)
        if path.endswith('/pulls/5922'):
            r['head']['repo'] = {'full_name': 'someone/platform'}
        return r

    monkeypatch.setattr(gh, 'call', fork)
    reviews.request(REPO, 5922)
    reviews.tick()
    assert not told


def test_asking_in_slack_reviews_in_that_thread(gh, told):
    receive(
        {
            'channel': 'C1',
            'ts': '50.1',
            'user': OWNER,
            'text': f'<@BCOMPANION> review https://github.com/{REPO}/pull/5922',
        },
        True,
    )
    reviews.tick()
    task = next(iter(state.state['tasks'].values()))
    assert (task['channel'], task['thread_ts']) == ('C1', '50.1')


def test_a_review_never_starts_on_the_fast_model(gh, monkeypatch):
    asked, fast = [], []
    monkeypatch.setattr(t3, 'triage', lambda prompt: asked.append(prompt) or {'ok': True, 'result': 'quick'})
    monkeypatch.setattr(t3, 'start_thread', lambda project, title, message, **kw: fast.append(kw) or ('T', ''))
    for ts, said in (('51.1', 'review https://github.com/{}/pull/5922'), ('51.2', '<https://github.com/{}/pull/5923>')):
        receive({'channel': 'C1', 'ts': ts, 'user': OWNER, 'text': '<@BCOMPANION> ' + said.format(REPO)}, True)
    reviews.tick()
    assert len(fast) == 2 and not any(kw.get('fast') for kw in fast) and not asked  # never sized: the big model


def test_a_bare_pr_link_is_a_review(gh, told):
    assert reviews.from_slack('C1', '52.1', '52.1', f'<@BCOMPANION> <https://github.com/{REPO}/pull/5922>')
    assert state.state['review_queue'][0]['id'] == f'{REPO}#5922'


def test_review_under_a_message_that_links_a_pr(gh, told, monkeypatch):
    root = {'ts': '53.0', 'user': 'U_ALI', 'text': f'ready for eyes: https://github.com/{REPO}/pull/5923'}
    monkeypatch.setattr(slack, 'thread_messages', lambda ch, tts, ts, since=None: [slack.thread_message(root)])
    assert reviews.from_slack('C1', '53.0', '53.1', '<@BCOMPANION> review this please')
    assert state.state['review_queue'][0]['id'] == f'{REPO}#5923'


def test_a_repo_the_app_cannot_see_is_refused_in_the_thread(gh, told, fresh_bot):
    assert reviews.from_slack('C1', '54.1', '54.1', '<@BCOMPANION> review https://github.com/other/repo/pull/1')
    assert "I can't see other/repo" in fresh_bot.text() and not state.state.get('review_queue')


def test_other_slack_asks_stay_tasks(gh, told):
    assert not reviews.from_slack('C1', '51.1', '51.1', '<@BCOMPANION> review the onboarding copy')
    assert not reviews.from_slack('C1', '51.2', '51.2', '<@BCOMPANION> look at #5922')
    assert not reviews.from_slack(
        'C1', '51.3', '51.3', f'<@BCOMPANION> fix the failing test in https://github.com/{REPO}/pull/5922'
    )


def finish(task, review):
    """The agent writes review.json; one poll publishes it."""
    with open(os.path.join(box_of(task), 'review.json'), 'w') as f:
        json.dump(review, f)
    outbox.tick(task)
    reviews.tick()


FINDINGS = [
    {
        'title': 'Retry duplicates the charge',
        'severity': 'blocking',
        'lane': 'correctness',
        'path': 'api/f.py',
        'line': 12,
        'start_line': 11,
        'body': 'When the call times out the retry charges again.',
        'suggestion': 'b\nc',
    },
    {
        'title': 'Old helper still called',
        'severity': 'nit',
        'path': 'api/g.py',
        'line': 3,
        'body': 'g calls the old helper.',
    },
]


def test_findings_become_one_review_with_inline_comments_where_they_fit(gh, told, fresh_bot):
    task = started(gh, told)
    finish(
        task,
        {
            'head': 'a' * 40,
            'findings': FINDINGS,
            'threads': [
                {'id': 'T_MINE', 'action': 'fixed', 'note': 'The guard is there now.'},
                {'id': 'T_HUMAN', 'action': 'retract', 'note': 'not ours'},
            ],
        },
    )
    _, _, body = next(c for c in gh.calls if c[1].endswith('/reviews'))
    assert body['event'] == 'COMMENT' and body['commit_id'] == 'a' * 40
    [inline] = body['comments']
    assert inline['path'] == 'api/f.py' and (inline['start_line'], inline['line']) == (11, 12)
    assert inline['side'] == inline['start_side'] == 'RIGHT'
    assert inline['body'].startswith('**Retry duplicates the charge** | `🔴 blocking` | `§ correctness`')
    assert '```suggestion\nb\nc\n```' in inline['body']
    assert body['body'].startswith('**Old helper still called** | `🟠 non-blocking`')
    assert f'https://github.com/{REPO}/blob/{"a" * 40}/api/g.py#L3' in body['body']
    assert [m[1]['id'] for m in gh.mutations] == ['T_MINE', 'T_MINE']
    assert not os.path.exists(os.path.join(box_of(task), '.token'))
    assert task['review']['summary'] == '2 findings (1 blocking)' and task['review']['published']
    assert fresh_bot.messages[-1]['text'] == f'Review of {REPO}#5922: changes requested'


def test_a_clean_review_is_a_thumbs_up_and_nothing_else(gh, told):
    task = started(gh, told)
    fixed = [{'id': 'T_MINE', 'action': 'fixed', 'note': 'Guarded now.'}]
    finish(task, {'head': 'a' * 40, 'findings': [], 'qa': {'verdict': 'skipped'}, 'threads': fixed})
    assert [c[1] for c in gh.calls if c[0] == 'POST'] == [f'/repos/{REPO}/issues/5922/reactions']
    assert task['review']['summary'] == 'no findings · QA not needed'


def test_a_finished_review_has_the_agent_remove_its_worktrees(gh, told, fresh_bot):
    task = started(gh, told)
    assert not fresh_bot.released  # still reviewing
    finish(task, {'head': 'a' * 40, 'findings': [], 'qa': {'verdict': 'skipped'}})
    assert fresh_bot.released == [task['thread']]


def test_a_comment_github_cannot_place_moves_into_the_body(gh, told):
    gh.reject_inline = True
    task = started(gh, told)
    finish(task, {'head': 'a' * 40, 'findings': FINDINGS[:1]})
    posts = [c[2] for c in gh.calls if c[1].endswith('/reviews')]
    assert len(posts) == 2 and posts[1]['comments'] == [] and 'Retry duplicates the charge' in posts[1]['body']
    assert '/api/f.py#L11-L12' in posts[1]['body'] and 'suggestion' not in posts[1]['body']


def test_no_thumbs_up_while_an_earlier_blocking_finding_still_stands(gh, told, fresh_bot):
    task = started(gh, told)
    finish(task, {'head': 'a' * 40, 'findings': [], 'qa': {'verdict': 'skipped'}})
    assert not [c for c in gh.calls if c[1].endswith('/reactions') or c[1].endswith('/reviews')]
    assert task['review']['summary'] == 'no new findings · 1 earlier blocking finding still open · QA not needed'
    assert fresh_bot.messages[-1]['text'] == f'Review of {REPO}#5922: changes requested'


def test_an_earlier_non_blocking_finding_left_open_does_not_hold_the_pr(gh, told, fresh_bot):
    gh.mine = '`🟠 non-blocking`'
    task = started(gh, told)
    finish(task, {'head': 'a' * 40, 'findings': [], 'qa': {'verdict': 'skipped'}})
    assert [c[1] for c in gh.calls if c[0] == 'POST'] == [f'/repos/{REPO}/issues/5922/reactions']
    assert task['review']['summary'] == 'no new findings · 1 earlier finding still open · QA not needed'
    assert task['review']['counts'] == {'findings': 0, 'blocking': 0, 'open': 1, 'open_blocking': 0, 'qa': 'skipped'}
    assert fresh_bot.messages[-1]['text'] == f'Review of {REPO}#5922: approved'


def test_an_earlier_finding_rewritten_as_blocking_holds_the_pr(gh, told):
    gh.mine = '`🟠 non-blocking`'
    task = started(gh, told)
    worse = {'title': 'Retry', 'severity': 'blocking', 'lane': 'correctness', 'body': 'Now it loses data.'}
    finish(
        task, {'head': 'a' * 40, 'findings': [], 'threads': [{'id': 'T_MINE', 'action': 'update', 'finding': worse}]}
    )
    assert task['review']['counts']['open_blocking'] == 1 and not [c for c in gh.calls if c[1].endswith('/reactions')]


def test_a_rereview_rewrites_a_changed_finding_in_place(gh, told):
    task = started(gh, told)
    changed = {
        'title': 'Retry still duplicates the charge',
        'severity': 'blocking',
        'lane': 'correctness',
        'body': 'Now via the queue.',
    }
    finish(
        task, {'head': 'a' * 40, 'findings': [], 'threads': [{'id': 'T_MINE', 'action': 'update', 'finding': changed}]}
    )
    [(name, args)] = gh.mutations
    assert name == 'updatePullRequestReviewComment' and args['id'] == 'C_T_MINE'
    assert args['body'].startswith('**Retry still duplicates the charge** | `🔴 blocking`')
    assert not [c for c in gh.calls if c[1].endswith('/reviews')]


QA_MD = 'Mobile: <img src="home-320.png" width="300" alt="Home">\n\n![Desktop](desk.png)\n\nLog in `/tmp/run.log`'
QA_DONE = {'head': 'a' * 40, 'findings': [], 'qa': {'verdict': 'pass', 'report': 'qa.md'}}


def qa_box(task):
    box = box_of(task)
    with open(os.path.join(box, 'qa.md'), 'w') as f:
        f.write(QA_MD)
    for name in ('home-320.png', 'desk.png', 'notes.txt'):
        open(os.path.join(box, name), 'w').close()
    return box


EVIDENCE = 'example-org/qa-evidence'


def test_there_is_one_qa_comment_per_pr_edited_on_every_review(gh, told, fresh_bot):
    set_settings({'qa_evidence_repo': EVIDENCE})
    task = started(gh, told)
    qa_box(task)
    finish(task, QA_DONE)
    [comment] = gh.comments
    body = comment['body']
    assert body.startswith('<!-- companion-qa-report -->')
    [tree] = gh.trees
    run = tree['tree'][0]['path'].rsplit('/', 1)[0]
    assert run.startswith(f'{REPO}/pr-5922/run-') and tree['base_tree'] == 'tree-of-commit0'
    assert sorted(t['path'].rsplit('/', 1)[-1] for t in tree['tree']) == ['desk.png', 'home-320.png']
    assert f'<img src="https://github.com/{EVIDENCE}/raw/commit1/{run}/home-320.png" width="300" alt="Home">' in body
    assert f'![Desktop](https://github.com/{EVIDENCE}/raw/commit1/{run}/desk.png)' in body
    assert '`/tmp/run.log`' in body and gh.evidence == 'commit1'
    assert all(EVIDENCE in c[1] for c in gh.calls if '/git/' in c[1])
    ended(task)
    again = started(gh, told)
    qa_box(again)
    finish(again, QA_DONE)
    assert len(gh.comments) == 1
    assert f'/repos/{REPO}/issues/comments/900' in [c[1] for c in gh.calls if c[0] == 'PATCH']
    assert gh.trees[1]['base_tree'] == 'tree-of-commit1' and gh.evidence == 'commit2'


def test_screenshots_that_cannot_be_stored_are_marked_and_the_thread_says_why(gh, told, fresh_bot, monkeypatch):
    def refuse(*a):
        raise GitHubError(403, 'Resource not accessible by integration')

    set_settings({'qa_evidence_repo': EVIDENCE})
    monkeypatch.setattr(reviews.pulls, 'upload_images', refuse)
    task = started(gh, told)
    qa_box(task)
    finish(task, QA_DONE)
    [comment] = gh.comments
    assert '_(screenshot not attached: home-320.png)_' in comment['body']
    assert f'could not store them in {EVIDENCE}' in fresh_bot.text()


def test_without_an_evidence_repository_screenshots_are_marked_not_stored(gh, told, fresh_bot):
    task = started(gh, told)
    qa_box(task)
    finish(task, QA_DONE)
    assert '_(screenshot not attached: desk.png)_' in gh.comments[0]['body'] and not gh.trees
    assert 'no QA screenshots repository is set' in fresh_bot.text()


def test_old_evidence_is_pruned_with_its_history(gh):
    now = 1_800_000_000
    gh.evidence = 'commit9'
    gh.listing = [
        {'path': 'README.md', 'mode': '100644', 'type': 'blob', 'sha': 'r'},
        {'path': f'{REPO}/pr-1/run-{now - 90 * 86400}/old.png', 'mode': '100644', 'type': 'blob', 'sha': 'o'},
        {'path': f'{REPO}/pr-2/run-{now - 86400}/new.png', 'mode': '100644', 'type': 'blob', 'sha': 'n'},
        {'path': f'{REPO}/pr-2', 'mode': '040000', 'type': 'tree', 'sha': 't'},
    ]
    assert reviews.pulls.prune_evidence(gh, EVIDENCE, now) == 1
    [tree] = gh.trees
    assert 'base_tree' not in tree and [e['sha'] for e in tree['tree']] == ['r', 'n']
    [ref] = [c for c in gh.calls if c[0] == 'PATCH' and c[1].endswith('/git/refs/heads/main')]
    assert ref[2]['force'] is True
    assert reviews.pulls.prune_evidence(gh, EVIDENCE, now - 86400 * 100) == 0


def test_comments_sit_only_on_pr_side_lines_of_one_hunk():
    files = [{'path': 'a.py', 'patch': PATCH}]
    assert report.placeable(files, 'a.py', 12)
    assert report.placeable(files, 'a.py', 15, 10)
    assert not report.placeable(files, 'a.py', 16)
    assert not report.placeable(files, 'a.py', 12, 9)
    assert not report.placeable(files, 'b.py', 12)


def test_the_hub_gets_the_few_diff_lines_a_comment_sits_on_not_the_diff():
    assert report.excerpt(PATCH, 12, around=1) == '+b\n+c\n+d'  # line 12 is "+c": one line either side
    assert report.excerpt(PATCH, 15, 14, around=0) == ' e\n f'  # a range: its own lines
    assert report.excerpt('', 12) == '' and report.excerpt(PATCH, None) == ''


def test_a_review_starts_without_the_diff_and_publish_reads_only_the_commented_files(gh):
    f = reviews.pulls.facts(gh, REPO, 5922)
    assert f['files'] == [{'path': 'api/f.py', 'status': 'modified', 'additions': 3, 'deletions': 0}]
    assert f['changed'] == 1
    assert not [c for c in gh.calls if '/files' in c[1]]  # nothing of the diff to start
    target = {'repo': REPO, 'number': 5922, 'installation': 7, 'url': ''}
    assert reviews.pulls.patches(gh, target, {'api/f.py'}) == {'api/f.py': PATCH}  # other.py's not kept


def reminders(monkeypatch):
    sent = []
    monkeypatch.setattr(t3, 'send', lambda thread, msg: sent.append(msg) or {'ok': True})
    return sent


def lead_chat(monkeypatch, qa_running):
    """The lead chat as T3 shows it: idle, its QA helper running or done, its last words a summary."""
    monkeypatch.setattr(tasks, 'SETTLE', 0)
    said = 'No findings · QA: 7 of 7 claims pass'
    monkeypatch.setattr(
        t3,
        'snapshot',
        lambda tid, since: {
            'running': False,
            'last_status': 'completed',
            'last_done': '2026-12-02T09:00:00.000Z',
            'messages': [('M1', '2026-12-02T09:00:00.000Z', said)],
            'requests': [],
            'workers': [('T_QA', 'QA', qa_running)],
            'prs': [],
            'interrupted_at': None,
        },
    )


def test_a_clean_review_that_ends_on_its_summary_after_qa_is_reminded_once_and_approved(
    gh, told, fresh_bot, monkeypatch
):
    sent = reminders(monkeypatch)
    task = started(gh, told)
    [e] = state.state['review_batch']['prs']
    lead_chat(monkeypatch, qa_running=True)
    tasks.tick(task)
    reviews.tick()
    assert sent == [] and machine.running(task) and e['state'] == 'reviewing'  # QA still out: the turn isn't over
    lead_chat(monkeypatch, qa_running=False)
    tasks.tick(task)  # QA reported, the lead ended on its summary without review.json
    assert sent == [] and machine.outcome(task) == 'answered'  # no reminder inside the turn
    reviews.tick()
    [msg] = sent
    assert 'A clean review is still handed over: "findings": []' in msg and 'not a hand-over' in msg
    assert machine.running(task) and e['nudged']
    finish(task, CLEAN)  # findings: [], its earlier thread fixed
    tasks.tick(task)
    reviews.tick()
    assert e['state'] == 'approved' and len(sent) == 1
    assert [c[1] for c in gh.calls if c[0] == 'POST'] == [f'/repos/{REPO}/issues/5922/reactions']


def test_a_review_ending_twice_without_a_hand_over_gets_one_reminder_in_all(gh, told, fresh_bot, monkeypatch):
    sent = reminders(monkeypatch)
    task = started(gh, told)
    [e] = state.state['review_batch']['prs']
    lead_chat(monkeypatch, qa_running=False)
    for _ in range(2):
        tasks.tick(task)
        reviews.tick()
    reviews.tick()
    assert len(sent) == 1 and e['state'] == 'failed' and not machine.running(task)
    said = 'No findings · QA: 7 of 7 claims pass'
    assert e['detail'] == f'It ended without posting a review, even after a reminder: {said}'


def run_again_after_its_batch(gh, told, monkeypatch):
    """A review that ended on a question, its batch over, answered from its thread: a re-run."""
    task = started(gh, told)
    ended(task, 'asked')
    reviews.tick()
    assert 'review_batch' not in state.state
    monkeypatch.setattr(t3, 'waiting_question', lambda tid: False)
    reviews.answer(task, 'Yes, go on', None, '90.1')
    assert machine.running(task)
    lead_chat(monkeypatch, qa_running=False)
    return task


def reminded(sent):
    return [m for m in sent if m.startswith('Your turn ended without handing the review over')]


def test_a_rerun_after_its_batch_ended_gets_the_same_one_reminder_then_fails(gh, told, fresh_bot, monkeypatch):
    sent = reminders(monkeypatch)
    task = run_again_after_its_batch(gh, told, monkeypatch)
    for _ in range(2):
        tasks.tick(task)
        reviews.tick()
    reviews.tick()
    assert len(reminded(sent)) == 1 and state.state['review_reruns'] == [] and not machine.running(task)
    last = fresh_bot.messages[-1]
    assert last['text'] == f'{REPO}#5922: failed' and last['thread_ts'] == task['thread_ts']
    assert 'It ended without posting a review, even after a reminder: No findings' in last['blocks'][0]['text']


def test_a_reminded_rerun_that_hands_over_a_clean_review_is_approved(gh, told, fresh_bot, monkeypatch):
    sent = reminders(monkeypatch)
    task = run_again_after_its_batch(gh, told, monkeypatch)
    tasks.tick(task)
    reviews.tick()
    assert len(reminded(sent)) == 1 and machine.running(task)
    finish(task, CLEAN)
    tasks.tick(task)
    reviews.tick()
    assert len(reminded(sent)) == 1 and state.state['review_reruns'] == []
    assert fresh_bot.messages[-1]['text'] == f'{REPO}#5922: approved'


def test_a_review_that_ends_without_posting_is_reminded_once_and_then_posts_as_usual(gh, told, fresh_bot, monkeypatch):
    sent = reminders(monkeypatch)
    task = started(gh, told)
    [e] = state.state['review_batch']['prs']
    task['latest'] = 'No findings'
    ended(task)
    reviews.tick()
    [msg] = sent
    assert f'{prompts.outbox(task["outbox"])}/review.json' in msg and 'never post, comment or approve on GitHub' in msg
    assert e['nudged'] and e['state'] == 'reviewing' and machine.running(task)
    assert machine.turn(task)['by'] == 'system'
    reviews.tick()
    assert len(sent) == 1 and 'review_batch' in state.state
    finish(task, CLEAN)
    assert e['state'] == 'approved' and len(sent) == 1
    assert fresh_bot.messages[-1]['text'] == f'Review of {REPO}#5922: approved'


def test_a_reminded_review_that_ends_again_without_posting_fails_and_the_batch_waits_for_it(
    gh, told, fresh_bot, monkeypatch
):
    set_settings({'review_slots': '2'})
    sent = reminders(monkeypatch)
    pulls_listed(5922, 5923)
    assert reviews.request(REPO, 5922) == '' and reviews.request(REPO, 5923) == ''
    reviews.tick()
    a, b = review(5922), review(5923)
    b['latest'] = 'No findings'
    ended(b)
    reviews.tick()
    finish(a, {'head': 'a' * 40, 'findings': FINDINGS})
    assert len(sent) == 1 and 'review_batch' in state.state
    assert not any(m['text'].startswith('All ') for m in fresh_bot.messages)
    ended(b)
    reviews.tick()
    assert len(sent) == 1 and 'review_batch' not in state.state
    done = fresh_bot.messages[-1]
    assert done['text'] == 'All 2 reviews done'
    lines = done['blocks'][0]['text'].split('\n')[1:]
    assert ' · changes requested' in lines[0]
    assert lines[1].endswith('· failed · It ended without posting a review, even after a reminder: No findings')


@pytest.mark.parametrize('outcome', ['stopped', 'asked', 'failed'])
def test_a_stopped_asking_or_failed_review_is_never_reminded(gh, told, fresh_bot, monkeypatch, outcome):
    sent = reminders(monkeypatch)
    task = started(gh, told)
    [e] = state.state['review_batch']['prs']
    ended(task, outcome)
    reviews.tick()
    assert sent == [] and e['state'] == outcome and 'nudged' not in e


def test_a_reminder_is_remembered_across_a_restart(gh, told, fresh_bot, monkeypatch):
    sent = reminders(monkeypatch)
    task = started(gh, told)
    ended(task)
    reviews.tick()
    state.save()
    restarted = state._load()
    state.state.clear()
    state.state.update(restarted)
    [e] = state.state['review_batch']['prs']
    assert e['nudged'] and machine.running(review(5922))
    ended(review(5922))
    reviews.tick()
    assert len(sent) == 1 and e['state'] == 'failed' and 'even after a reminder' in e['detail']


def test_screenshots_named_any_way_become_their_uploaded_copies():
    urls = {'a.png': 'https://x/a.png', 'b.png': 'https://x/b.png'}
    text = report.qa_body('see `/tmp/a.png` and <img alt="B" src="./b.png" width="600">', urls)
    assert text == 'see ![a](https://x/a.png) and <img alt="B" src="https://x/b.png" width="600">'
    assert report.qa_body('<img src="c.png" width="300">', {}, ['c.png']) == '_(screenshot not attached: c.png)_'


def test_a_review_with_only_a_limitation_says_plainly_what_was_and_was_not_checked(gh, told):
    task = started(gh, told)
    qa_box(task)
    limitation = 'The new screens were not tried on a device: no Android build of this commit exists.'
    finish(task, {**QA_DONE, 'qa': {'verdict': 'partial', 'report': 'qa.md'}, 'limitation': limitation})
    _, _, body = next(c for c in gh.calls if c[1].endswith('/reviews'))
    first, checked, qa = body['body'].split('\n\n')
    assert first == '**No problems found in what was checked, but part of this PR was not checked.**'
    assert checked == f'**Not checked:** {limitation}'
    assert qa.startswith('**QA:** partly verified · [full report](https://')


CLEAN = {'head': 'a' * 40, 'findings': [], 'threads': [{'id': 'T_MINE', 'action': 'fixed', 'note': 'Guarded now.'}]}


def card_now(bot, ts):
    """The card's markdown as last posted or edited."""
    edits = [u for u in bot.updates if u['ts'] == ts]
    return (edits[-1] if edits else bot.messages[int(float(ts)) - 1])['blocks'][0]['text']  # fake ts: n-th post


def pulls_listed(*numbers):
    state.state['pulls'] = [{'id': f'{REPO}#{n}', 'repo': REPO, 'number': n, 'title': f'PR {n}'} for n in numbers]


def review(number):
    return reviews.latest(f'{REPO}#{number}')[1]


def test_a_hub_run_of_three_has_one_card_a_quiet_reply_per_review_and_one_done_message(
    gh, told, fresh_bot, monkeypatch
):
    set_settings({'review_slots': '2'})
    pulls_listed(5922, 5923, 5924)
    for n in (5922, 5923, 5924):
        assert reviews.request(REPO, n) == ''
    [card] = fresh_bot.messages
    ts = state.state['review_batch']['card']
    assert (card['channel'], card['thread_ts'], ts) == ('D_OWNER', None, '1.0')
    assert card_now(fresh_bot, ts).startswith(':mag: **Reviewing 3 pull requests** · 3 queued\n')
    assert f'[#5924](https://github.com/{REPO}/pull/5924) PR 5924 · queued' in card_now(fresh_bot, ts)

    reviews.tick()
    assert len(fresh_bot.messages) == 1
    lines = card_now(fresh_bot, ts).split('\n')
    assert lines[1].endswith('· reviewing') and lines[2].endswith('· reviewing') and lines[3].endswith('· queued')
    first, second = review(5922), review(5923)
    assert first['thread_ts'] == second['thread_ts'] == ts and first['line'] is None
    assert len({state.key_of(first), state.key_of(second)}) == 2

    finish(first, {'head': 'a' * 40, 'findings': FINDINGS})
    [done] = fresh_bot.messages[1:]
    assert (done['thread_ts'], done['text']) == (ts, f'{REPO}#5922: changes requested')
    assert done['blocks'][1]['elements'][0]['text'] == '1 of 3 reviews done'
    assert (
        card_now(fresh_bot, ts).split('\n')[3].endswith('· changes requested · 2 blocking')
    )  # its new one and the one still open
    assert card_now(fresh_bot, ts).startswith(':mag: **Reviewing 3 pull requests** · 1 done')
    runs = [p['review']['run'] for p in reviews.rows(lambda k, t: {'status': 'done', 'outcome': ''})]
    assert runs == [{'n': 1, 'of': 3, 'done': True}, {'n': 2, 'of': 3, 'done': False}, {'n': 3, 'of': 3, 'done': False}]

    ended(first)
    reviews.tick()
    third = review(5924)
    finish(second, CLEAN)
    third['latest'] = 'The build broke on install.'
    ended(third, 'failed')
    ended(second)
    reviews.tick()

    assert not any(m.get('reply_broadcast') for m in fresh_bot.messages)
    replies = [m['text'] for m in fresh_bot.messages if m['thread_ts'] == ts]
    assert replies == [f'{REPO}#5922: changes requested', f'{REPO}#5923: approved', f'{REPO}#5924: failed']
    top = [m for m in fresh_bot.messages if m['thread_ts'] is None]
    assert [m['text'] for m in top] == ['Reviewing 1 pull request · 1 queued', 'All 3 reviews done']
    lines = top[1]['blocks'][0]['text'].split('\n')[1:]
    assert [line.split(' · ')[1] for line in lines] == ['changes requested', 'approved', 'failed']
    assert 'The build broke on install.' in lines[2]
    assert card_now(fresh_bot, ts).startswith(':checkered_flag: **Reviewed 3 pull requests** · 2 done · 1 failed\n')
    assert 'review_batch' not in state.state


def test_a_run_asked_in_a_slack_thread_stays_in_that_thread(gh, told, fresh_bot):
    link = f'https://github.com/{REPO}/pull/'
    assert reviews.from_slack('C1', '60.1', '60.1', f'<@BCOMPANION> review {link}5922')
    assert reviews.from_slack('C1', '60.1', '60.2', f'<@BCOMPANION> review {link}5923')
    assert reviews.from_slack('C1', '61.1', '61.1', f'<@BCOMPANION> review {link}5924')
    joined = fresh_bot.messages[-1]
    assert joined['thread_ts'] == '61.1' and 'Added app#5924 to the review batch' in joined['text']
    reviews.tick()
    a, b, c = review(5922), review(5923), review(5924)
    assert {(t['channel'], t['thread_ts']) for t in (a, b, c)} == {('C1', '60.1')}
    finish(a, CLEAN)
    finish(b, {'head': 'a' * 40, 'findings': FINDINGS})
    ended(c, 'stopped')
    reviews.tick()
    in_thread = [m['text'] for m in fresh_bot.messages if m['thread_ts'] == '60.1']
    assert in_thread[1:] == [
        f'{REPO}#5922: approved',
        f'{REPO}#5923: changes requested',
        f'{REPO}#5924: stopped',
        'All 3 reviews done',
    ]
    assert in_thread[0].startswith('Reviewing 1 pull request')
    assert [m['thread_ts'] for m in fresh_bot.messages].count('61.1') == 1
    assert not any(m.get('reply_broadcast') for m in fresh_bot.messages)


def test_a_run_of_one_says_it_is_done_exactly_once(gh, told, fresh_bot):
    task = started(gh, told)
    finish(task, CLEAN)
    turn = {'last_status': 'completed', 'last_done': None, 'messages': [], 'requests': [], 'workers': [], 'prs': []}
    tasks._finish_turn(task, turn)
    reviews.tick()
    card, done = fresh_bot.messages
    assert card['thread_ts'] is None and done['thread_ts'] is None
    assert done['text'] == f'Review of {REPO}#5922: approved'
    assert card_now(fresh_bot, '1.0').startswith(':checkered_flag: **Reviewed 1 pull request**')


def test_a_review_that_cannot_start_says_so_once(gh, told, fresh_bot, monkeypatch):
    def gone(*a):
        raise GitHubError(404, 'Not Found')

    monkeypatch.setattr(reviews.pulls, 'facts', gone)
    reviews.request(REPO, 5922)
    reviews.tick()
    _, done = fresh_bot.messages
    assert done['text'] == f'Review of {REPO}#5922: failed' and 'Not Found' in done['blocks'][0]['text']
    assert 'review_batch' not in state.state and not told


def snap(running=False, requests=()):
    return {
        'running': running,
        'last_status': '',
        'last_done': None,
        'messages': [],
        'requests': list(requests),
        'workers': [['w1', 'QA', running]],
        'prs': [],
    }


def asking(rid, question):
    return rid, 'user_input', {'questions': [{'question': question, 'options': [{'label': 'main'}, {'label': 'dev'}]}]}


def test_a_question_goes_to_the_batch_thread_and_the_answer_to_its_own_review(gh, fresh_bot, monkeypatch):
    chats, answered = [], []
    monkeypatch.setattr(
        t3, 'start_thread', lambda project, title, message, fast=False: chats.append(title) or (f'T{len(chats)}', '')
    )
    monkeypatch.setattr(t3, 'waiting_question', lambda tid: True)
    monkeypatch.setattr(t3, 'answer', lambda tid, msg: answered.append((tid, msg)) or {'ok': True})
    for n in (5922, 5923):
        reviews.request(REPO, n)
    reviews.tick()
    a, b = review(5922), review(5923)
    ts = a['thread_ts']
    snaps = {'T1': snap(requests=[asking('r1', 'Which base branch?')]), 'T2': snap(running=True)}
    monkeypatch.setattr(t3, 'snapshot', lambda tid, since: snaps[tid])
    for t in (a, b):
        tasks.tick(t)
    reviews.tick()
    [question] = fresh_bot.messages[1:]
    assert question['thread_ts'] == ts and not question.get('reply_broadcast')
    assert question['blocks'][0]['text'].startswith(f':mag: **[{REPO}#5922](https://github.com/{REPO}/pull/5922)**\n')
    assert 'Which base branch?' in question['blocks'][0]['text']
    assert card_now(fresh_bot, ts).split('\n')[1].endswith('· waiting for you')
    assert card_now(fresh_bot, ts).split('\n')[2].endswith('· reviewing')

    def reply(at, text):
        dm = {'channel': 'D_OWNER', 'channel_type': 'im', 'thread_ts': ts, 'ts': at, 'user': OWNER, 'text': text}
        receive(dm, False)

    reply('90.1', '2')
    assert answered == [('T1', 'dev')] and not a['question'] and machine.running(b) and not b.get('question')

    snaps['T1'] = snap(requests=[asking('r2', 'Run QA on mobile too?')])
    snaps['T2'] = snap(requests=[asking('r3', 'Which flag?')])
    for t in (a, b):
        tasks.tick(t)
    reply('90.2', '1')
    assert 'Several reviews are going here (#5922, #5923)' in fresh_bot.messages[-1]['blocks'][0]['text']
    assert len(answered) == 1
    reply('90.3', '#5923 1')
    assert answered[-1] == ('T2', 'main') and a['question']
    assert len(fresh_bot.messages) == 5  # the card, three questions, one "which review?"


def test_the_hub_gets_a_short_review_once_it_is_done(gh, told, monkeypatch):
    set_settings({'review_slots': '1'})
    pulls_listed(5922, 5923)
    for n in (5922, 5923):
        reviews.request(REPO, n)
    reviews.tick()
    task = review(5922)
    shown = {r['number']: r['review'] for r in reviews.rows(publish.card)}
    assert shown[5922]['status'] == 'working' and shown[5923]['status'] == 'queued'
    assert 'detail' not in shown[5922] and 'detail' not in shown[5923]

    qa_box(task)
    finish(task, {**QA_DONE, 'findings': FINDINGS})
    ended(task)
    shown = {r['number']: r['review'] for r in reviews.rows(publish.card)}
    assert 'detail' not in shown[5923]
    detail = shown[5922]['detail']
    blocking, nit = detail['findings']
    assert blocking == {
        'title': 'Retry duplicates the charge',
        'severity': 'blocking',
        'lane': 'correctness',
        'path': 'api/f.py',
        'line': 12,
        'start_line': 11,
        'body': 'When the call times out the retry charges again.',
        'link': f'https://github.com/{REPO}/blob/{"a" * 40}/api/f.py#L11-L12',
        'excerpt': ' a\n+b\n+c\n+d\n e\n f',  # the lines it sits on, three either side: not the diff
    }
    assert nit['severity'] == 'non-blocking' and nit['link'].endswith('/api/g.py#L3')
    assert nit['excerpt'] == ''  # api/g.py: not in the diff read, so no lines to show
    assert detail['qa']['verdict'] == 'pass' and detail['qa']['url'] == 'https://github.com/qa/900'
    assert detail['qa']['text'].startswith('Mobile: _(screenshot not attached: home-320.png)_')
    assert detail['review_url'] == 'https://github.com/review/1'


def test_long_text_is_cut_after_a_sentence_or_between_words():
    sentences = reviews._trim('This is one sentence. ' * 40, 500)
    assert len(sentences) <= 500 and sentences.endswith('sentence. …')
    words = reviews._trim('word ' * 300, 500)
    assert len(words) <= 500 and words.endswith('word …')
    assert reviews._trim('short', 500) == 'short'


def test_hub_asks_are_not_counted_as_reviews(gh, told):
    state.state['tasks']['D_OWNER:9.0'] = {'preview': True, 'turn': dict(RUNNING), 'start': ''}
    reviews.refresh()
    assert all(r['review'] is None for r in reviews.rows(lambda k, t: {}))
    for n in (5922, 5923):
        reviews.request(REPO, n)
    reviews.tick()
    assert len(told) == 2


@pytest.mark.parametrize(
    'linked, mode, dms', [('sam-albahrani', 'tag', 1), ('someone-else', 'tag', 0), ('Sam-Albahrani', 'owner', 0)]
)
def test_a_linked_author_hears_the_result_once(gh, told, fresh_bot, linked, mode, dms):
    set_settings({'mode': mode, 'github_people': [{'github': linked, 'slack': 'U_ALI'}, {'github': 'x'}]})
    t0 = time.time()
    task = started(gh, told)
    finish(task, {'head': 'a' * 40, 'findings': FINDINGS})
    finish(task, {'head': 'a' * 40, 'findings': FINDINGS})  # published again for the same commit
    sent = [m for m in fresh_bot.messages if m['channel'] == 'D_U_ALI']
    assert len(sent) == dms
    with config.COMP.session() as s:
        logged = s.execute(
            select(Event.title, Event.ok).where(Event.title.startswith('Review result for'), Event.at >= t0)
        ).all()
    assert logged == [('Review result for app#5922', True)] * dms  # the hub's Delivered list shows each DM
    if dms:
        assert sent[0]['blocks'][0]['text'] == (
            f':mag: Companion reviewed your pull request [app#5922](https://github.com/{REPO}/pull/5922): '
            'changes requested · 2 new findings (1 blocking) · 1 earlier blocking finding still open'
            ' — [see the review](https://github.com/review/1)'
        )


LIMITED = "You've hit your 5-hour limit · resets 1:50am (Asia/Riyadh)"


def ended_on_a_limit(tid, since):
    return {
        'running': False,
        'last_status': 'failed',
        'last_done': '2026-11-16T20:00:00.000Z',
        'messages': [],
        'requests': [],
        'workers': [],
        'prs': [],
    }


def test_reviews_stopped_by_the_usage_limit_pause_on_a_short_calm_card(gh, told, fresh_bot, monkeypatch):
    set_settings({'review_slots': '3'})
    monkeypatch.setattr(t3, 'snapshot', ended_on_a_limit)
    pulls_listed(5922, 5923, 5924)
    for n in (5922, 5923, 5924):
        reviews.request(REPO, n)
    reviews.tick()
    ts = state.state['review_batch']['card']
    a, b, c = review(5922), review(5923), review(5924)
    for t in (a, b):
        t['latest'] = LIMITED
        tasks.tick(t)  # hits the limit
    finish(c, CLEAN)
    ended(c)
    reviews.tick()
    reviews.tick()

    assert machine.running(a) and a['paused'] and b['paused'] and 'review_batch' in state.state
    assert a['phase'] == 'paused'
    md = card_now(fresh_bot, ts)
    head, *lines = md.split('\n')
    resumes = say(a['paused']['resumes_at'], 'near')
    assert head == f':mag: **Reviewing 3 pull requests** · 1 done · 2 paused until {resumes}'
    assert [line.split(' · ', 1)[1] for line in lines] == ['paused', 'paused', 'approved']
    assert lines[0].startswith(':double_vertical_bar: [#5922](') and 'resets' not in md
    told_once = [m for m in fresh_bot.messages if m['text'] == 'Paused for the usage limit']
    assert len(told_once) == 1 and told_once[0]['thread_ts'] == ts
    assert f'reviews resume at {resumes}' in told_once[0]['blocks'][0]['text']
    assert not any(m['text'].startswith('All ') for m in fresh_bot.messages)
    shown = {p['number']: p['review'] for p in reviews.rows(publish.card)}
    assert shown[5922]['status'] == 'paused' and shown[5922]['resumes_at'] == a['paused']['resumes_at']


def test_finished_lines_say_their_counts_and_wait_for_the_running_ones():
    e = {'id': f'{REPO}#6129', 'url': 'https://x/6129', 'title': 'A title that goes on for well over forty characters'}
    assert (
        reviews._line(dict(e, task='k', state='reviewing'))
        == ':arrows_counterclockwise: [#6129](https://x/6129) A title that goes on for well over… · reviewing'
    )
    approved = dict(e, state='approved', counts={'findings': 2, 'blocking': 0, 'open': 0, 'open_blocking': 0, 'qa': ''})
    assert reviews._line(approved).endswith('· approved · 2 findings')
    changes = dict(
        e,
        state='changes',
        counts={'findings': 3, 'blocking': 1, 'open': 0, 'open_blocking': 0, 'qa': 'fail'},
        detail='QA found problems',
    )
    assert reviews._line(changes).endswith('· changes requested · 1 blocking')
    assert reviews._card({'prs': [approved, dict(e, task='k', state='paused', paused=0)]})[0] == (
        'Reviewing 2 pull requests · 1 done · 1 paused for the usage limit'
    )


def test_the_people_who_can_work_on_the_repos_are_merged_once_and_capped(gh):
    reviews.refresh()
    people = reviews.heartbeat()['people']
    assert [p['login'] for p in people] == ['ali-example', 'Sam-Albahrani']
    assert people[1]['avatar'] == 'https://img/a.png'  # the author's own entry comes first
    assert reviews.heartbeat()['repos'] == ['example-org/API', 'example-org/qa-evidence']  # private ones only

    class Denied:
        def assignees(self, repo, limit):
            if repo.endswith('/a'):
                raise GitHubError(403, 'Resource not accessible by integration')
            return [{'login': f'user{n:03d}', 'avatar': ''} for n in range(limit)]

    listed = [
        {'repo': 'o/a', 'author': 'Zed'},
        {'repo': 'o/b', 'author': 'dependabot[bot]'},
        {'repo': 'o/b', 'author': 'ZED'},
    ]
    found = reviews.pulls.people(Denied(), listed, cap=5)
    assert [p['login'] for p in found] == ['user000', 'user001', 'user002', 'user003', 'user004']
    assert [p['login'] for p in reviews.pulls.people(Denied(), listed[:1])] == ['Zed']


def test_the_lead_settles_its_own_chat_once_review_json_is_written(gh, told):
    # T3 refuses the companion's token for auto-mode chats, so the chat settles itself; a failed turn stays active
    started(gh, told)
    _, _, message = told[0]
    assert 't3_thread_organize' in message and '"settle"' in message
    assert message.index('review.json LAST') < message.index('"settle"')
    assert 't3_thread_organize' in reviews.NUDGE and '"settle"' in reviews.NUDGE


def test_the_brief_hands_over_a_clean_review_too_before_any_summary(gh, told):
    started(gh, told)
    _, _, message = told[0]
    assert '"findings": []' in message and 'a clean review is handed over' in message
    assert message.index('review.json LAST') < message.index('"findings": [], "qa"') < message.index('one short line')
    assert 'That line is never the hand-over' in message
    assert 'QA child thread reports its per-claim results to you and stops; it never writes review.json' in message


def colleague_dm(ts, text, user='U_SALAH'):
    return {'channel': 'D_SALAHBOT', 'channel_type': 'im', 'ts': ts, 'user': user, 'text': text}


@pytest.fixture
def their_dm(monkeypatch):
    monkeypatch.setattr(routing.requests, 'own_dm', lambda ch: True)


def test_a_colleague_dms_a_pr_link_and_hears_the_result_in_their_thread(gh, told, fresh_bot, their_dm):
    set_settings({'github_people': [{'github': 'sam-albahrani', 'slack': 'U_SALAH'}]})
    receive(colleague_dm('70.1', f'hey can you look at this? https://github.com/{REPO}/pull/5922'), False)
    ack = next(m for m in fresh_bot.messages if m['channel'] == 'D_SALAHBOT')
    assert (ack['channel'], ack['thread_ts']) == ('D_SALAHBOT', '70.1')
    assert 'On it: reviewing' in ack['blocks'][0]['text']
    assert status_line(fresh_bot, ack) == ':hourglass_flowing_sand: Queued · next up'
    reviews.tick()
    task = review(5922)
    assert task['channel'] == 'D_OWNER'  # the batch, and the review's questions, stay with the owner
    assert '· for Salah' in card_now(fresh_bot, state.state['review_batch']['card'])
    assert status_line(fresh_bot, ack).startswith(':arrows_counterclockwise: Reviewing · started ')
    task['workers_said'] = 3
    task['question'] = True
    reviews.tick()
    assert status_line(fresh_bot, ack) == ':raised_hand: Waiting for Sam to answer a question from the review'
    task['question'] = False
    reviews.tick()
    assert status_line(fresh_bot, ack).endswith(' · 3 reviewers on it')
    edits = len(fresh_bot.updates)
    reviews.tick()
    assert len(fresh_bot.updates) == edits  # edited only when it changes
    finish(task, {'head': 'a' * 40, 'findings': FINDINGS})
    assert status_line(fresh_bot, ack).startswith(':octagonal_sign: Changes requested · ')
    theirs = [m for m in fresh_bot.messages if m['channel'] == 'D_SALAHBOT']
    assert [m['text'] for m in theirs] == ['Reviewing app#5922', 'Review of app#5922: changes requested']
    assert '2 new findings (1 blocking) · 1 earlier blocking finding still open' in theirs[-1]['blocks'][0]['text']
    assert not [m for m in fresh_bot.messages if m['channel'] == 'D_U_SALAH']  # no second DM as the author


def test_a_colleagues_failed_review_says_so_without_the_details(gh, told, fresh_bot, their_dm):
    receive(colleague_dm('71.1', f'https://github.com/{REPO}/pull/5922'), False)
    reviews.tick()
    review(5922)['latest'] = 'Internal: the token in /secrets broke'
    ended(review(5922), 'failed')
    reviews.tick()
    said = [m['blocks'][0]['text'] for m in fresh_bot.messages if m['channel'] == 'D_SALAHBOT']
    assert 'failed; Sam has the details' in said[-1] and 'token' not in said[-1]


def test_a_colleague_can_queue_all_their_reviews(gh, told, fresh_bot, their_dm):
    for n in (5922, 5923, 5924, 5925):
        receive(colleague_dm(f'72.{n}', f'review https://github.com/{REPO}/pull/{n}'), False)
    assert [q['number'] for q in state.state['review_queue']] == [5922, 5923, 5924, 5925]
    assert not [m for m in fresh_bot.messages if 'Not reviewing' in m['text']]


@pytest.mark.parametrize('settings', [{'review_requests': 'off'}, {'review_requests': 'access'}, {'mode': 'owner'}])
def test_who_can_ask_for_reviews_is_the_owners_choice(gh, told, fresh_bot, their_dm, settings):
    set_settings(settings)
    receive(colleague_dm('73.1', f'https://github.com/{REPO}/pull/5922'), False)
    assert not state.state.get('review_queue')
    assert fresh_bot.messages[-1]['text'] == f'Hi <@U_SALAH>, I only take tasks from <@{OWNER}>.'


def test_a_colleague_without_a_link_hears_they_can_ask_for_a_review(gh, told, fresh_bot, their_dm):
    receive(colleague_dm('74.1', 'can you fix the login page?'), False)
    assert 'but I can review a pull request: send me its GitHub link' in fresh_bot.messages[-1]['text']
    assert not state.state.get('review_queue')


def test_someone_with_access_still_gives_tasks_that_mention_a_pr(gh, told, fresh_bot, their_dm, monkeypatch):
    set_settings({'access': ['U_SALAH']})
    calls = []
    monkeypatch.setattr(tasks, 'start', lambda *a, **kw: calls.append(a))
    receive(colleague_dm('75.1', f'fix the failing test in https://github.com/{REPO}/pull/5922'), False)
    assert calls and not state.state.get('review_queue')


def slack_links(*numbers):
    """PR links the way Slack sends a pasted list: <url|label>, one per line."""
    return '\n'.join(f'<https://github.com/{REPO}/pull/{n}|github.com/{REPO}/pull/{n}>' for n in numbers)


def test_someone_with_access_pasting_pr_links_gets_a_review_of_each(gh, told, fresh_bot, their_dm, monkeypatch):
    set_settings({'access': ['U_SALAH']})
    calls = []
    monkeypatch.setattr(tasks, 'start', lambda *a, **kw: calls.append(a))
    receive(colleague_dm('79.1', slack_links(5922, 5923, 5922)), False)
    assert not calls and [q['number'] for q in state.state['review_queue']] == [5922, 5923]
    ours = [m['text'] for m in fresh_bot.messages if m['channel'] == 'D_SALAHBOT']
    assert ours == ['Reviewing app#5922', 'Reviewing app#5923']


def test_a_colleague_pasting_a_long_list_gets_every_pr_queued(gh, told, fresh_bot, their_dm):
    receive(colleague_dm('79.2', slack_links(*range(5922, 5929))), False)
    assert [q['number'] for q in state.state['review_queue']] == list(range(5922, 5929))


def test_prs_in_a_list_that_cannot_be_reviewed_are_named_in_one_reply(gh, told, fresh_bot, their_dm):
    other = '\n<https://github.com/other/repo/pull/1|github.com/other/repo/pull/1>'
    receive(colleague_dm('79.4', slack_links(5922) + other), False)
    assert [q['number'] for q in state.state['review_queue']] == [5922]
    said = fresh_bot.messages[-1]['blocks'][0]['text']
    assert said.startswith(":warning: Not reviewing:\n- repo#1: I can't see other/repo")


def test_a_list_sent_through_an_ai_app_is_still_a_review(gh, told, fresh_bot, their_dm, monkeypatch):
    # Ali's message as Slack sent it: the links, Slack's "Sent using" footer, then the same links over http
    set_settings({'access': ['U_SALAH']})
    calls = []
    monkeypatch.setattr(tasks, 'start', lambda *a, **kw: calls.append(a))
    http = slack_links(5922, 5923).replace('<https://', '<http://')
    receive(colleague_dm('79.5', slack_links(5922, 5923) + ' *Sent using* <@U0CLAUDE1>\n' + http), False)
    assert not calls and [q['number'] for q in state.state['review_queue']] == [5922, 5923]


@pytest.mark.parametrize(
    'text, kind, prs',
    [
        (slack_links(5922) + ' *Sent using* <@U0CLAUDE1>', 'review', [5922]),
        ('review ' + slack_links(5922, 5923), 'review', [5922, 5923]),
        ('review this please', 'review', []),
        ('fix the failing test in ' + slack_links(5922), 'task', [5922]),
        ('look at #5922', 'task', []),
        ('can you fix the login page?', 'task', []),
    ],
)
def test_reading_a_message_decides_review_or_task(text, kind, prs):
    r = reviews.read(text)
    assert (r['kind'], [n for _, n in r['prs']]) == (kind, prs) and r['why']


def test_the_owner_tagging_several_pr_links_reviews_them_all(gh, told):
    assert reviews.from_slack('C1', '79.3', '79.3', '<@BCOMPANION> ' + slack_links(5922, 5923))
    assert [q['number'] for q in state.state['review_queue']] == [5922, 5923]


def test_a_task_agent_hands_pr_links_to_review(gh, told, fresh_bot):
    # what the patterns missed: the chat's agent sees it is a review request and hands the PRs over
    t = state.new_task(
        'D_SALAHBOT', '85.1', 'T_ASK', 'PRs', 'ask-box', '85.1', None, ROUTE, party=machine.party_of('U_SALAH')
    )
    t['audit'] = tasks.audit('U_SALAH', 'in a DM')
    machine.open_case(t, 'own', private={'ch': 'D_OWNER', 'ts': '900.1'}, copy={'ch': 'D_OWNER', 'ts': '899.1'})
    machine.begin_turn(t, 'colleague', 'thread')
    links = [f'https://github.com/{REPO}/pull/5922', f'https://github.com/{REPO}/pull/5923']
    agent_sends(t, {'type': 'review', 'prs': [*links, 'https://github.com/other/repo/pull/1']})
    assert [q['number'] for q in state.state['review_queue']] == [5922, 5923]
    it = t['items'][-1]
    assert (it['kind'], it['state']) == ('review', 'applied') and "repo#1: I can't see other/repo" in it['note']
    theirs = [m['text'] for m in fresh_bot.messages if m['channel'] == 'D_SALAHBOT']
    assert theirs == ['Reviewing app#5922', 'Reviewing app#5923']
    agent_sends(t, {'type': 'review', 'prs': ['no links here']})
    assert t['items'][-1]['state'] == 'refused'
    assert '"type": "review"' in prompts.sending('/box', 'Sam', [])


STACK_LINK = f'<https://github.com/{REPO}/stack/77|github.com/{REPO}/stack/77>'


def under_review():
    """The PR numbers whose review chat is running."""
    return sorted(
        state.review_of(t)['number'] for t in state.state['tasks'].values() if state.review_of(t) and machine.running(t)
    )


def reviews_for(number):
    return [t for t in state.state['tasks'].values() if state.review_of(t).get('number') == number]


def end_review(number, outcome='failed'):
    """The review's chat ends; one poll settles it, the next moves its stack on."""
    ended(review(number), outcome)
    reviews.tick()
    reviews.tick()


def said(bot, text):
    return any(text in json.dumps(m) for m in bot.messages)


def test_a_stack_link_reviews_its_open_prs_one_at_a_time_from_the_bottom(gh, told, fresh_bot):
    set_settings({'review_slots': '3'})
    gh.stacks[77] = [(5924, 'open'), (5922, 'open'), (5923, 'closed'), (5925, 'open')]
    assert reviews.from_slack('C1', '90.1', '90.1', '<@BCOMPANION> ' + STACK_LINK)
    assert said(fresh_bot, ':books: app stack #77: 3 open pull requests, reviewed one at a time from the bottom.')
    reviews.tick()
    assert under_review() == [5924]
    end_review(5924)
    assert under_review() == [5922]
    card = card_now(fresh_bot, state.state['review_batch']['card'])
    assert ':books: app stack #77 · 2 of 4 taken · now app#5922 · one at a time' in card
    end_review(5922)
    assert under_review() == [5925]  # 5923 is closed
    end_review(5925)
    assert not state.state.get('review_stacks') and 'review_batch' not in state.state
    assert said(fresh_bot, ':checkered_flag: app stack #77: every open pull request reviewed.')


def test_prs_sent_beside_their_stack_are_reviewed_once_in_its_turn(gh, told, fresh_bot):
    set_settings({'review_slots': '3'})
    gh.stacks[77] = [(5922, 'open'), (5923, 'open')]
    assert reviews.from_slack('C1', '91.1', '91.1', slack_links(5922, 5923, 5924) + '\n' + STACK_LINK)
    reviews.tick()
    assert under_review() == [5922, 5924]  # 5924 isn't in the stack: it runs beside it
    end_review(5922)
    assert under_review() == [5923, 5924]
    end_review(5923)
    end_review(5924)
    assert [len(reviews_for(n)) for n in (5922, 5923, 5924)] == [1, 1, 1]


def test_a_stack_waits_for_its_pr_already_under_review_instead_of_running_it_again(gh, told, fresh_bot):
    set_settings({'review_slots': '3'})
    gh.stacks[77] = [(5922, 'open'), (5923, 'open')]
    assert reviews.request(REPO, 5923) == ''
    assert reviews.from_slack('C1', '92.1', '92.1', STACK_LINK)
    assert reviews.from_slack('C1', '92.2', '92.2', STACK_LINK)
    assert said(fresh_bot, 'that stack is already being reviewed, one PR at a time')
    reviews.tick()
    assert under_review() == [5922, 5923]
    end_review(5922)
    assert under_review() == [5923] and len(reviews_for(5923)) == 1
    end_review(5923)
    assert not state.state.get('review_stacks') and len(reviews_for(5923)) == 1


def test_stopping_a_stacks_review_leaves_the_prs_above_it(gh, told, fresh_bot):
    gh.stacks[77] = [(5922, 'open'), (5923, 'open')]
    assert reviews.from_slack('C1', '93.1', '93.1', STACK_LINK)
    reviews.tick()
    end_review(5922, 'stopped')
    assert under_review() == [] and not reviews_for(5923) and not state.state.get('review_stacks')
    assert said(fresh_bot, 'stopped at app#5922; the PRs above it were left.')


def test_a_stack_link_reads_as_a_review_and_the_agent_can_hand_one_over(gh, told, fresh_bot):
    r = reviews.read(STACK_LINK + ' *Sent using* <@U0CLAUDE1>')
    assert (r['kind'], r['stacks'], r['prs']) == ('review', [(REPO, 77)], [])
    assert reviews.read('fix the stack ' + STACK_LINK)['kind'] == 'task'
    gh.stacks[77] = [(5922, 'open')]
    t = state.new_task('C1', '94.1', 'T_ASK', 'stack', 'stack-box', '94.1', None, ROUTE)
    t['audit'] = tasks.audit(OWNER, 'in #general')
    assert reviews.from_task(t, [f'https://github.com/{REPO}/stack/77']) == (['app stack #77'], [])
    assert [q['number'] for q in state.state['review_queue']] == [5922]
    assert reviews.from_task(t, [f'https://github.com/{REPO}/stack/78'])[1][0].startswith(
        "app stack #78: I couldn't read it from GitHub"
    )


def status_line(bot, msg):
    """The grey status line of a colleague's "On it" message, as last posted or edited."""
    ts = bot.messages.index(msg) + 1
    edits = [u for u in bot.updates if u['ts'] == f'{ts}.0' and u['channel'] == msg['channel']]
    return (edits[-1] if edits else msg)['blocks'][-1]['elements'][0]['text']


def test_a_colleague_asking_for_a_review_already_going_follows_it(gh, told, fresh_bot, their_dm):
    task = started(gh, told)
    receive(colleague_dm('76.1', f'https://github.com/{REPO}/pull/5922'), False)
    ack = fresh_bot.messages[-1]
    assert 'Already on it' in ack['blocks'][0]['text'] and not state.state['review_queue']
    assert status_line(fresh_bot, ack).startswith(':arrows_counterclockwise: Reviewing')
    assert '· for Salah' in card_now(fresh_bot, state.state['review_batch']['card'])
    receive(colleague_dm('76.2', f'https://github.com/{REPO}/pull/5922', user='U_ALI'), False)
    receive(colleague_dm('76.3', f'https://github.com/{REPO}/pull/5922'), False)
    assert 'Still on it' in fresh_bot.messages[-1]['blocks'][0]['text']
    finish(task, CLEAN)
    results = [m['channel'] for m in fresh_bot.messages if m['text'] == 'Review of app#5922: approved']
    assert sorted(results) == ['D_SALAHBOT', 'D_SALAHBOT']  # each follower once (the fake DM is shared)
    assert len(told) == 1


def test_a_queued_colleague_sees_how_many_are_ahead(gh, told, fresh_bot, their_dm):
    set_settings({'review_slots': '1'})
    for n in (5922, 5923):
        reviews.request(REPO, n)
    reviews.tick()
    receive(colleague_dm('77.1', f'https://github.com/{REPO}/pull/5924'), False)
    ack = fresh_bot.messages[-1]
    assert status_line(fresh_bot, ack) == ':hourglass_flowing_sand: Queued · 1 ahead'
    finish(review(5922), CLEAN)
    ended(review(5922))  # its chat ended: the slot is free
    reviews.tick()
    assert machine.running(review(5923))
    assert status_line(fresh_bot, ack) == ':hourglass_flowing_sand: Queued · next up'


def test_a_dm_missed_while_it_could_not_see_it_is_replayed_once(gh, told, fresh_bot, their_dm, monkeypatch):
    link = f'https://github.com/{REPO}/pull/'
    history = [
        {'ts': '80.3', 'user': 'U_SALAH', 'text': f'{link}5923'},
        {'ts': '80.2', 'user': 'U_SALAH', 'text': f'{link}5922'},
        {'ts': '80.1', 'user': 'BCOMPANION', 'bot_id': 'B1', 'text': 'Companion reviewed your pull request'},
        {'ts': '79.0', 'user': 'U_SALAH', 'text': f'{link}5924'},
    ]
    monkeypatch.setattr(fresh_bot, 'conversations_history', lambda **kw: {'messages': history}, raising=False)
    routing.replay('D_SALAHBOT')
    routing.replay('D_SALAHBOT')  # each message is handled once
    assert [q['number'] for q in state.state['review_queue']] == [5922, 5923]


def test_the_hub_says_who_asked_for_a_review(gh, told, fresh_bot, their_dm):
    receive(colleague_dm('78.1', f'https://github.com/{REPO}/pull/5922'), False)
    reviews.tick()
    task = review(5922)
    k = next(k for k, t in state.state['tasks'].items() if t is task)
    assert publish.card(k, task)['requester'] == 'Salah'
    receive(colleague_dm('78.2', f'https://github.com/{REPO}/pull/5922', user='U_ALI'), False)
    assert publish.card(k, task)['requester'] == 'Salah, Ali'
    other = started(gh, told, 5923)
    k2 = next(k for k, t in state.state['tasks'].items() if t is other)
    assert publish.card(k2, other)['requester'] == ''  # the owner's own: "started by you"


def test_a_review_waits_in_the_queue_while_the_agent_restarts(gh, told, fresh_bot, their_dm, monkeypatch):
    receive(colleague_dm('76.1', f'review https://github.com/{REPO}/pull/5922'), False)
    monkeypatch.setattr(t3, 'agent_up', lambda: False)
    reviews.tick()
    assert [q['number'] for q in state.state['review_queue']] == [5922]
    assert not any(machine.outcome(t) == 'failed' for t in state.state['tasks'].values())


def test_a_github_read_cut_short_is_asked_again_but_a_write_never_twice(monkeypatch):

    answers: list[object] = []

    class Answer(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def urlopen(req, timeout=0):
        got = answers.pop(0)
        if isinstance(got, Exception):
            raise got
        return Answer(got)

    monkeypatch.setattr(github.urllib.request, 'urlopen', urlopen)
    monkeypatch.setattr(github.time, 'sleep', lambda s: None)
    app = github.App('1', 'key')
    answers[:] = [http.client.IncompleteRead(b'x' * 10, 34402), b'{"ok": true}']
    assert app.call('GET', '/repos/o/r/pulls/1', auth='token t') == {'ok': True}  # the diff, on the second try
    answers[:] = [http.client.IncompleteRead(b'', 5), b'{"ok": true}']
    with pytest.raises(http.client.IncompleteRead):
        app.call('POST', '/repos/o/r/issues/1/comments', {'body': 'x'}, auth='token t')  # might have landed
    assert answers == [b'{"ok": true}']


def test_a_slow_review_start_does_not_hold_up_other_tasks(gh, fresh_bot, t3_quiet, monkeypatch):
    opened, began = threading.Event(), threading.Event()

    def slow_start(project, title, message, fast=False):
        began.set()
        assert opened.wait(10)
        return 'T_REV', ''

    monkeypatch.setattr(t3, 'start_thread', slow_start)
    monkeypatch.setattr(jobs, 'run_later', lambda fn, *args: threading.Thread(target=fn, args=args).start())
    turn = {'running': True, 'last_status': None, 'last_done': None, 'messages': [], 'requests': [], 'workers': []}
    turn['prs'] = []
    monkeypatch.setattr(t3, 'snapshot', lambda tid, since: turn)
    other = state.new_task('C9', '9.1', 'T1', 'Check the queue', 'x', '9.1', None, ROUTE, party=machine.party_of())
    machine.begin_turn(other, 'owner', 'thread')
    assert reviews.request(REPO, 5922) == ''
    main.poll_once()
    assert began.wait(5)  # the review's chat is starting, on a thread of its own
    turn.update(running=False, last_status='completed', last_done=t3db.stamp())
    turn['messages'] = [('m1', t3db.stamp(), 'The queue is empty.')]
    took = time.monotonic()
    main.poll_once()  # the other task's turn ends while T3 is still starting the review
    assert time.monotonic() - took < 2
    assert not machine.running(other) and 'The queue is empty.' in fresh_bot.text()
    free = []
    probe = threading.Thread(target=lambda: free.append(state.lock.acquire(timeout=2)) or state.lock.release())
    probe.start()
    probe.join()
    assert free == [True]  # the start holds the state lock only to record the review
    assert [q['number'] for q in state.state['review_queue']] == [5922] and not reviewing()  # and not started twice
    opened.set()
    for _ in range(100):
        if not reviews._starting:
            break
        time.sleep(0.05)
    [task] = reviewing()
    assert machine.running(task) and not state.state['review_queue']


def reviewing():
    return [t for t in state.state['tasks'].values() if t.get('review')]


def test_a_review_stopped_then_carried_on_publishes_its_verdict(gh, told, fresh_bot):
    started(gh, told, 5923)  # a batch of two: it goes on while one is stopped
    task = started(gh, told)
    e = state.state['review_batch']['prs'][-1]
    ended(task, 'stopped')  # a restart cut its run, and the turn ended as stopped
    reviews.tick()
    assert e['state'] == 'stopped'
    machine.begin_turn(task, 't3', 't3')  # T3 carried the chat on
    reviews.tick()
    assert e['state'] == 'reviewing'
    finish(task, CLEAN)
    assert e['state'] == 'approved' and 'approved' in fresh_bot.text().lower()


def test_a_verdict_published_on_a_review_the_batch_had_as_stopped_is_recorded(gh, told, fresh_bot):
    task = started(gh, told)
    [e] = state.state['review_batch']['prs']
    ended(task, 'answered')  # the live shape: published (counts set), then refused as stopped
    task['review'].update(summary='1 finding · QA partly verified', url=f'https://github.com/{REPO}/pull/5922#r1')
    e.update(state='stopped', counts={'findings': 1, 'blocking': 0, 'open': 0, 'open_blocking': 0, 'qa': 'partial'})
    reviews.tick()
    assert e['state'] == 'approved' and e['link'].endswith('#r1') and e['detail'].startswith('1 finding')
    assert f'Review of {REPO}#5922: approved' in fresh_bot.text()


def test_a_slow_publish_holds_neither_the_poll_nor_the_review_open_meanwhile(gh, told, t3_quiet, monkeypatch):
    task = started(gh, told)
    [e] = state.state['review_batch']['prs']
    posting, posted = threading.Event(), threading.Event()
    real = reviews.pulls.thumbs_up

    def slow_thumbs_up(app, f):
        posting.set()
        assert posted.wait(10)
        real(app, f)

    monkeypatch.setattr(reviews.pulls, 'thumbs_up', slow_thumbs_up)
    monkeypatch.setattr(jobs, 'run_later', lambda fn, *args: threading.Thread(target=fn, args=args).start())
    with open(os.path.join(box_of(task), 'review.json'), 'w') as f:
        json.dump(CLEAN, f)
    ended(task, 'answered')
    took = time.monotonic()
    main.poll_once()
    assert posting.wait(5) and time.monotonic() - took < 3
    main.poll_once()  # its turn is over, but its verdict is on the way: not a failure, no reminder
    assert e['state'] == 'reviewing' and not e.get('nudged')
    posted.set()
    for _ in range(100):
        if not reviews._publishing:
            break
        time.sleep(0.05)
    assert e['state'] == 'approved'


def test_a_queued_review_the_queue_lost_is_queued_again_and_runs(gh, told):
    assert reviews.request(REPO, 5922) == ''
    state.state['review_queue'].clear()  # a restart mid-start, before start kept its item queued
    [e] = state.state['review_batch']['prs']
    assert e['state'] == 'queued' and 'task' not in e  # the live shape (netzerosa/platform#6805)
    reviews.tick()
    [task] = reviewing()
    assert machine.running(task) and e['task'] and len(told) == 1 and not state.state['review_queue']
    reviews.tick()
    assert len(told) == 1  # once


def test_a_start_t3_refused_stays_queued_and_is_tried_again_then_fails_with_the_reason(gh, monkeypatch):
    tries = []
    monkeypatch.setattr(t3, 'start_thread', lambda *a, **kw: tries.append(1) or (None, 'Could not reach T3'))
    assert reviews.request(REPO, 5922) == ''
    monkeypatch.setitem(state.state, 'pulls', [{'id': f'{REPO}#5922', 'repo': REPO, 'number': 5922}])
    reviews.tick()
    [e] = state.state['review_batch']['prs']
    assert e['state'] == 'queued' and e['tries'] == 1 and [q['number'] for q in state.state['review_queue']] == [5922]
    assert 'trying again at' in reviews.rows(lambda k, t: {})[0]['review']['outcome']
    reviews.tick()
    assert len(tries) == 1  # not before its time
    for _ in range(reviews.START_TRIES - 1):
        e['retry_at'] = 0
        reviews.tick()
    assert len(tries) == reviews.START_TRIES and e['state'] == 'failed' and 'Could not reach T3' in e['detail']
    assert not state.state['review_queue']
