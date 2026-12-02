import time

import pytest
from conftest import OWNER, ROUTE, agent_sends, set_settings

from bot import errands, ledger, machine, mirror, slack, state, t3, t3db, tasks
from bot.t3db import Message


def task(running=True, who=None, kind='owner', case=None, outcome='answered', **extra):
    """A task in the middle of a turn (`running`), or after one that ended with `outcome`."""
    now = t3db.stamp()
    t = {
        'thread': 'T1',
        'title': 'Check the queue',
        'route': ROUTE,
        'channel': 'C9',
        'thread_ts': '9.1',
        'outbox': 'x',
        'trigger_ts': '9.1',
        'line': {'ch': 'C9', 'ts': 'ts9', 'since': 0},
        'start': now,
        'burst_start': now,
        'seen': '',
        'step_from': '',
        'asked': [],
        'prs': [],
        'workers_said': 0,
        'last_status': '',
        'last_status_at': 0,
        'quiet_since': 0,
        'options': {},
        'party': {'kind': kind, 'user': who or OWNER},
        **extra,
    }
    if case:
        t['case'] = case
    t['turn'] = {
        'n': 1,
        'by': 'owner' if kind == 'owner' else 'colleague',
        'state': 'running' if running else 'ended',
        'outcome': '' if running else outcome,
        'at': 0,
        'ended': 0,
    }
    machine.settle(t)
    state.state['tasks'][state.key(t['channel'], t['thread_ts'])] = t
    return t


def snapshot(status, answer=None):
    messages = [('m1', t3db.stamp(), answer)] if answer else []
    return lambda tid, since: {
        'running': False,
        'last_status': status,
        'last_done': t3db.stamp(),
        'messages': messages,
        'requests': [],
        'workers': [],
        'prs': [],
    }


def test_a_finished_turn_posts_the_answer(monkeypatch, t3_quiet, fresh_bot):
    monkeypatch.setattr(t3, 'snapshot', snapshot('completed', 'The queue is empty.'))
    t = task()
    tasks.tick(t)
    assert not machine.running(t) and machine.outcome(t) == 'answered' and t['phase'] == 'answered'
    assert 'queue is empty' in fresh_bot.text()
    assert [(i['kind'], i['to'], i['state']) for i in ledger.items(t)] == [('final', 'thread', 'sent')]


def test_a_turn_ending_in_a_question_answered_by_message_closes_and_asks(monkeypatch, t3_quiet, fresh_bot):
    ask = snapshot('completed', 'Could you send a link to the new feedback?')
    item = {'questions': [{'question': 'Which one?', 'options': [{'label': 'Staging'}, {'label': 'Prod'}]}]}
    monkeypatch.setattr(t3, 'snapshot', lambda tid, since: {**ask(tid, since), 'asked': [item]})
    t = task()
    tasks.tick(t)
    assert not machine.running(t) and machine.outcome(t) == 'asked' and t['phase'] == 'waiting_answer'
    assert t['question'] and t['options'] == {'1': 'Staging', '2': 'Prod'}
    assert 'send a link' in fresh_bot.text() and 'Staging' in fresh_bot.text()


def test_a_busy_model_gets_an_automatic_continue(monkeypatch, t3_quiet):
    monkeypatch.setattr(t3, 'snapshot', snapshot('failed'))
    monkeypatch.setattr(t3, 'run_error', lambda tid: '{"message": "Selected model is at capacity"}')
    t = task()
    tasks.tick(t)
    assert machine.running(t) and t['retry']['state'] == 'waiting' and t['retry']['count'] == 1


def test_with_auto_retry_off_the_failure_is_reported(monkeypatch, t3_quiet):
    set_settings({'auto_retry': False})
    monkeypatch.setattr(t3, 'snapshot', snapshot('failed'))
    monkeypatch.setattr(t3, 'run_error', lambda tid: '{"message": "Selected model is at capacity"}')
    t = task()
    tasks.tick(t)
    assert not machine.running(t) and machine.outcome(t) == 'failed' and t['phase'] == 'failed'


def test_an_errand_that_needs_nothing_closes_quietly(monkeypatch, t3_quiet, fresh_bot):
    monkeypatch.setattr(t3, 'snapshot', snapshot('completed', 'NO_ACTION: only Sam can decide this'))
    t = task(
        who='U_SALAH',
        kind='errand',
        channel='D_OWNER',
        case={'head': 'errand', 'mode': 'private', 'copy': None, 'private': {'ch': 'D_OWNER', 'ts': '9.1'}},
    )
    tasks.tick(t)
    assert machine.outcome(t) == 'nothing_to_do' and t['phase'] == 'nothing_to_do'
    assert t['closed'].endswith('Nothing needed')
    assert not fresh_bot.messages
    assert ledger.items(t)[-1]['state'] == 'silent' and ledger.items(t)[-1]['text'] == 'only Sam can decide this'


def errand_turn(monkeypatch, answer):
    """An errand whose turn ends with `answer`; -> (task, what the errand saw of its turn's end, in order)."""
    monkeypatch.setattr(t3, 'snapshot', snapshot('completed', answer))
    seen = []
    close_head, after_turn = errands.close_head, errands.after_turn

    def closing(t, line, emoji):
        seen.append(('head', line, machine.running(t)))
        close_head(t, line, emoji)

    def after(t, completed):
        seen.append(('after_turn', completed, machine.running(t)))
        after_turn(t, completed)

    monkeypatch.setattr(errands, 'close_head', closing)
    monkeypatch.setattr(errands, 'after_turn', after)
    t = task(
        who='U_SALAH',
        kind='errand',
        channel='D_OWNER',
        case={'head': 'errand', 'mode': 'private', 'copy': None, 'private': {'ch': 'D_OWNER', 'ts': '9.1'}},
    )
    tasks.tick(t)
    return t, seen


def test_an_errand_needing_nothing_closes_its_head_then_sends_what_waited_while_its_turn_still_runs(
    monkeypatch, t3_quiet
):
    t, seen = errand_turn(monkeypatch, 'NO_ACTION: only Sam can decide this')
    assert seen == [('head', ':white_check_mark: Nothing needed', True), ('after_turn', True, True)]
    assert machine.outcome(t) == 'nothing_to_do' and t['closed'].endswith('Nothing needed')


def test_any_other_errand_turn_leaves_the_head_and_sends_what_waited(monkeypatch, t3_quiet):
    t, seen = errand_turn(monkeypatch, 'Done: Salah has access now.')
    assert seen == [('after_turn', True, True)] and machine.outcome(t) == 'answered'


def test_a_failure_at_the_turns_end_stops_it_there(monkeypatch, t3_quiet):
    monkeypatch.setattr(t3, 'snapshot', snapshot('completed', 'Done.'))
    monkeypatch.setattr(errands, 'after_turn', lambda t, completed: 1 / 0)
    t = task(who='U_SALAH', kind='errand', channel='D_OWNER')
    with pytest.raises(ZeroDivisionError):
        tasks.tick(t)
    assert machine.running(t)


def test_a_turn_with_nothing_new_posts_nothing(monkeypatch, t3_quiet, fresh_bot):
    monkeypatch.setattr(t3, 'snapshot', snapshot('completed', 'NO_REPLY: edited the earlier reply to add #6291'))
    t = task()
    tasks.tick(t)
    assert not machine.running(t) and machine.outcome(t) == 'silent'
    assert 'NO_REPLY' not in fresh_bot.text() and '6291' not in fresh_bot.text()


@pytest.mark.parametrize(
    'message, is_status',
    [
        ('status?', True),
        ("how's it going", True),
        ('any update?', True),
        ("what's going on?", True),
        ('where is it at', True),
        ('updates?', True),
        ('update', True),
        ('any news?', True),
        ('push the updates', False),
        ('fix the status badge', False),
        ('check the status page and update the docs please now', False),
    ],
)
def test_status_questions_are_told_apart_from_instructions(message, is_status):
    assert tasks.is_status_ask(message) is is_status


def test_a_child_cut_off_by_a_restart_holds_the_turn_until_t3_resumes_it(monkeypatch, t3_quiet, fresh_bot):
    # the lead ended its turn waiting on QA; a restart interrupted QA's run: nothing is over yet
    cut = t3db.stamp()
    waiting = snapshot('completed', 'Waiting on the QA child thread.')
    monkeypatch.setattr(t3, 'snapshot', lambda tid, since: {**waiting(tid, since), 'interrupted_at': cut})
    t = task()
    tasks.tick(t)
    assert machine.running(t) and 'Waiting on the QA' not in fresh_bot.text()


def test_a_cut_off_run_that_t3_never_resumes_ends_the_turn_after_the_grace(monkeypatch, t3_quiet):
    cut = '2026-01-01T00:00:00Z'  # long past RESUME_GRACE
    done = snapshot('completed', 'Waiting on the QA child thread.')
    monkeypatch.setattr(t3, 'snapshot', lambda tid, since: {**done(tid, since), 'interrupted_at': cut})
    t = task()
    tasks.tick(t)
    assert not machine.running(t)


def test_nothing_is_concluded_while_the_agent_is_down(monkeypatch, t3_quiet):
    monkeypatch.setattr(t3, 'snapshot', snapshot('completed', 'Done.'))
    monkeypatch.setattr(t3, 'agent_up', lambda: False)
    t = task()
    tasks.tick(t)
    assert machine.running(t) and t['down_since']
    t['down_since'] -= tasks.AGENT_DOWN_LIMIT + 1  # down for too long: decide as before
    tasks.tick(t)
    assert not machine.running(t) and machine.outcome(t) == 'answered'


def test_history_lists_what_was_done_with_the_person_lately(monkeypatch):
    set_settings({'github_people': [{'github': 'salah-gh', 'slack': 'U_SALAH'}]})
    now = t3db.epoch(t3db.stamp())
    review = {'id': 'org/platform#6257', 'title': 'group trees', 'author': 'Salah-GH', 'asked_by': []}
    task(False, channel='C1', thread_ts='1.1', thread='T_R', review=review)
    task(False, 'U_SALAH', 'colleague', channel='C1', thread_ts='2.1', thread='T_G', title='Fix the export')
    task(False, 'U_ALI', 'colleague', channel='C1', thread_ts='3.1', thread='T_OTHER', title='Not Salah')
    task(False, 'U_SALAH', 'colleague', channel='C1', thread_ts='4.1', thread='T_OLD', start='2026-01-01T00:00:00Z')
    task(True, 'U_SALAH', 'colleague', channel='C1', thread_ts='5.1', thread='T_NOW', title='Still going')
    lines = tasks.history_with('U_SALAH', now)
    assert len(lines) == 3
    assert 'Reviewed org/platform#6257 (group trees): answered · T3 chat T_R' in lines[0]
    assert 'Task "Fix the export": answered · T3 chat T_G' in lines[1]
    assert 'Task "Still going": in progress · T3 chat T_NOW' in lines[2]


def test_a_new_message_in_a_dm_sees_the_last_days_and_its_history(monkeypatch, t3_quiet):
    calls, prompts_sent = [], []

    def history(**kw):
        calls.append(kw)
        return {'messages': [{'ts': '80.1', 'user': 'U_SALAH', 'text': 'I fixed them'}]}

    monkeypatch.setattr(slack.app.client, 'conversations_history', history)
    monkeypatch.setattr(
        t3, 'start_thread', lambda project, title, message, fast=False: prompts_sent.append(message) or ('T_NEW', '')
    )
    monkeypatch.setattr(tasks, 'history_with', lambda uid, now=None: ['- [9:58 AM] Reviewed org/p#6257: posted'])
    tasks.start('D_U_SALAH', '80.1', '80.1', 'I fixed them', guest='U_SALAH')
    assert float(calls[0]['latest']) - float(calls[0]['oldest']) == 3 * 86400 and calls[0]['limit'] == 20
    assert 'the 3 days before it' in prompts_sent[0] and 'Reviewed org/p#6257' in prompts_sent[0]


@pytest.mark.parametrize('ask', ['status?', 'btw did you run the e2e tests?', '/btw which branch?'])
@pytest.mark.parametrize('busy', [True, False])
def test_a_side_question_is_answered_by_the_quick_model_and_never_reaches_the_chat(
    monkeypatch, t3_quiet, fresh_bot, ask, busy
):
    sent, asked = [], []
    monkeypatch.setattr(t3, 'busy', lambda tid: busy)
    monkeypatch.setattr(t3, 'send', lambda tid, msg: sent.append(msg) or {'ok': True})
    monkeypatch.setattr(t3, 'digest', lambda tid: 'Running: yes\n- reasoning: running the e2e tests')
    monkeypatch.setattr(
        t3, 'triage', lambda prompt: asked.append(prompt) or {'ok': True, 'result': 'Running the e2e tests.'}
    )
    t = task(running=busy)
    turn = dict(t['turn'])
    tasks.follow_up(t, ask, None, '9.5', 'thread')
    assert not sent and 'running the e2e tests' in asked[0] and 'btw' not in asked[0].split('Question: ')[1][:8]
    assert 'Running the e2e tests.' in fresh_bot.text() and "the agent wasn't interrupted" in fresh_bot.text()
    assert t['turn'] == turn  # a side answer is no turn


def test_without_the_quick_model_a_status_ask_gets_the_plain_summary(monkeypatch, t3_quiet, fresh_bot):
    monkeypatch.setattr(t3, 'digest', lambda tid: '')
    monkeypatch.setattr(t3, 'triage', lambda prompt: {'ok': False, 'error': 'down'})
    monkeypatch.setattr(t3, 'snapshot', lambda tid, since: {**snapshot('completed', 'x')(tid, since), 'running': True})
    monkeypatch.setattr(t3, 'open_run_since', lambda tid: None)
    monkeypatch.setattr(t3, 'last_answer', lambda tid: 'Half way through the migration.')
    tasks.follow_up(task(), 'status?', None, '9.6', 'thread')
    assert 'Half way through the migration' in fresh_bot.text()


@pytest.mark.parametrize('mode', ['private', 'shared'])
def test_a_colleagues_status_ask_gets_the_record_only_in_a_shared_case(monkeypatch, t3_quiet, fresh_bot, mode):
    # private: the agent's work is for the owner, so the ask goes to the agent; shared: the thread is public anyway
    monkeypatch.setattr(t3, 'digest', lambda tid: 'r')
    monkeypatch.setattr(t3, 'triage', lambda prompt: {'ok': True, 'result': 'Reviewing PR 6257.'})
    t = task(
        True,
        'U_SALAH',
        'colleague',
        channel='D_U_SALAH',
        thread_ts='60.1',
        case={
            'head': 'own',
            'mode': mode,
            'copy': {'ch': 'D_OWNER', 'ts': '61.0'},
            'private': {'ch': 'D_OWNER', 'ts': '61.1'},
        },
    )
    mirror.begin(t)
    slack.noticed(fresh_bot.say('D_U_SALAH', '60.1', '60.5', 'U_SALAH', 'any update?'))
    tasks.follow_up(t, 'any update?', None, '60.5', 'thread', 'U_SALAH')
    in_copy = [m for m in fresh_bot.messages if m['channel'] == 'D_OWNER' and m.get('thread_ts') == '61.0']
    assert 'any update?' in str(in_copy)  # copied into the case's copy
    theirs = any(m['channel'] == 'D_U_SALAH' and 'Reviewing PR 6257.' in str(m) for m in fresh_bot.messages)
    assert theirs is (mode == 'shared')


@pytest.mark.parametrize('delivery', ['queued', 'started'])
def test_a_follow_up_that_waits_behind_the_running_turn_says_so(monkeypatch, t3_quiet, fresh_bot, delivery):
    monkeypatch.setattr(t3, 'send', lambda tid, msg: {'ok': True, 'result': {'delivery': delivery}})
    monkeypatch.setattr(t3, 'digest', lambda tid: 'r')
    monkeypatch.setattr(t3, 'triage', lambda prompt: {'ok': True, 'result': 'Running the deep reviews.'})
    tasks.follow_up(task(), 'the table looks broken on mobile', None, '9.7', 'thread')
    told = 'Queued: the agent reads this when its current step ends. Right now: Running the deep reviews.'
    assert (told in fresh_bot.text()) is (delivery == 'queued')


def sized_as(monkeypatch, word):
    """The quick model's verdict on every ask; -> the prompts it was given."""
    asked = []
    monkeypatch.setattr(t3, 'triage', lambda prompt: asked.append(prompt) or {'ok': True, 'result': word})
    return asked


def starts(monkeypatch):
    """Every chat started: (prompt, fast); a DM with nothing before the ask."""
    monkeypatch.setattr(slack.app.client, 'conversations_history', lambda **kw: {'messages': []})
    begun = []
    monkeypatch.setattr(
        t3, 'start_thread', lambda project, title, message, fast=False: begun.append((message, fast)) or ('T_NEW', '')
    )
    return begun


def test_a_simple_question_starts_on_the_fast_model_and_is_answered_there(monkeypatch, t3_quiet, fresh_bot):
    asked, begun = sized_as(monkeypatch, 'quick'), starts(monkeypatch)
    tasks.start('D_OWNER', '70.1', '70.1', 'what time is the standup?')
    [(prompt, fast)] = begun
    assert fast and 'what time is the standup?' in asked[0] and '"type": "escalate"' in prompt
    t = next(iter(state.state['tasks'].values()))
    assert t['model'] == 'fast'
    monkeypatch.setattr(t3, 'snapshot', snapshot('completed', 'At 10:00.'))
    tasks.tick(t)
    assert machine.outcome(t) == 'answered' and 'At 10:00.' in fresh_bot.text()


@pytest.mark.parametrize('verdict', [{'ok': True, 'result': 'deep'}, {'ok': False, 'error': 'down'}])
def test_a_big_or_unsized_ask_starts_on_the_default_model(monkeypatch, t3_quiet, verdict):
    monkeypatch.setattr(t3, 'triage', lambda prompt: verdict)
    begun = starts(monkeypatch)
    tasks.start('D_OWNER', '71.1', '71.1', 'fix the flaky login test and open a PR')
    [(prompt, fast)] = begun
    assert not fast and 'escalate' not in prompt
    assert 'model' not in next(iter(state.state['tasks'].values()))


def test_with_the_setting_off_nothing_is_sized_and_all_starts_on_the_default_model(monkeypatch, t3_quiet):
    set_settings({'fast_start': False})
    asked, begun = sized_as(monkeypatch, 'quick'), starts(monkeypatch)
    tasks.start('D_OWNER', '72.1', '72.1', 'hi')
    assert not asked and [fast for _p, fast in begun] == [False]


def test_a_task_too_big_for_the_fast_model_moves_once_to_the_default_model_in_the_same_chat(
    monkeypatch, t3_quiet, fresh_bot
):
    switched, sent, runs = [], [], {'after': False}
    monkeypatch.setattr(t3, 'escalate', lambda tid: switched.append(tid) or {'ok': True})
    monkeypatch.setattr(t3, 'send', lambda tid, msg: sent.append((tid, msg)) or {'ok': True})
    monkeypatch.setattr(t3, 'run_after', lambda tid, iso: runs['after'])
    t = task(model='fast')
    agent_sends(t, {'type': 'escalate', 'why': 'needs a code change'})
    assert switched == ['T1'] and t['model'] == 'default'
    [(tid, msg)] = sent
    assert tid == 'T1' and 'needs a code change' in msg  # the same chat: it has the whole conversation
    monkeypatch.setattr(t3, 'snapshot', snapshot('completed', 'NO_REPLY: escalated'))
    tasks.tick(t)  # the fast run is over, the default model's has yet to start: the turn goes on
    assert machine.running(t) and 'escalated' not in fresh_bot.text()
    runs['after'] = True
    monkeypatch.setattr(t3, 'snapshot', snapshot('completed', 'Fixed it: PR #12.'))
    tasks.tick(t)
    assert machine.outcome(t) == 'answered' and 'Fixed it' in fresh_bot.text()
    assert [(i['kind'], i['text']) for i in ledger.items(t)] == [('final', 'Fixed it: PR #12.')]  # one answer
    assert 'escalated' not in t
    agent_sends(t, {'type': 'escalate', 'why': 'again'})  # already on the default model: nothing happens
    assert switched == ['T1'] and len(sent) == 1


def test_a_run_a_t3_restart_cancelled_holds_the_turn_until_t3_carries_on(monkeypatch, t3_quiet, fresh_bot):
    t = task()
    monkeypatch.setattr(t3, 'snapshot', snapshot('cancelled'))
    tasks.tick(t)
    assert machine.running(t) and 'Stopped' not in fresh_bot.text()
    monkeypatch.setattr(t3, 'snapshot', snapshot('completed', 'Carried on and done.'))
    tasks.tick(t)
    assert machine.outcome(t) == 'answered' and 'Carried on and done.' in fresh_bot.text()


def test_a_cancelled_run_nothing_carries_on_ends_the_turn_as_stopped(monkeypatch, t3_quiet, fresh_bot):
    t = task()
    long_ago = t3db.stamp(time.time() - tasks.CANCEL_GRACE - 1)
    monkeypatch.setattr(t3, 'snapshot', lambda tid, since: {**snapshot('cancelled')(tid, since), 'last_done': long_ago})
    tasks.tick(t)
    assert machine.outcome(t) == 'stopped' and 'Stopped' in fresh_bot.text()


def mid_turn(typed, status=None, answer=None):
    """t3.snapshot() of a turn under way (status None) or ended, whose latest ask was typed in T3 (or not: None)."""
    done = snapshot(status, answer) if status else lambda tid, since: {**snapshot('')(tid, since), 'running': True}
    return lambda tid, since: {**done(tid, since), 'typed': typed}


def test_a_message_typed_in_t3_mid_turn_takes_the_turn_there_and_nothing_reaches_slack(
    monkeypatch, t3_quiet, fresh_bot
):
    t = task()
    monkeypatch.setattr(t3, 'snapshot', mid_turn('Why the PR title change'))
    tasks.tick(t)
    assert machine.running(t) and machine.in_t3(t) and t['line'] is None
    before = len(fresh_bot.messages)
    monkeypatch.setattr(t3, 'snapshot', mid_turn('Why the PR title change', 'completed', "I didn't rename #6832."))
    tasks.tick(t)
    assert machine.outcome(t) == 'answered' and len(fresh_bot.messages) == before
    assert '6832' not in fresh_bot.text() and not ledger.items(t)


def test_a_bare_continue_typed_in_t3_keeps_the_turn_in_slack(monkeypatch, t3_quiet, fresh_bot):
    t = task()
    monkeypatch.setattr(t3, 'snapshot', mid_turn('Continue', 'completed', 'Found it: she was signed out.'))
    tasks.tick(t)
    assert not machine.in_t3(t) and 'Found it' in fresh_bot.text()


def test_after_a_t3_turn_the_next_slack_message_is_answered_in_slack(monkeypatch, t3_quiet, fresh_bot):
    t = task()
    monkeypatch.setattr(t3, 'snapshot', mid_turn('Why the PR title change', 'completed', "I didn't rename #6832."))
    tasks.tick(t)
    assert machine.in_t3(t) and not machine.running(t)
    tasks.follow_up(t, 'deploy it to prod', None, '9.7', 'thread')
    assert machine.running(t) and not machine.in_t3(t)
    monkeypatch.setattr(t3, 'snapshot', mid_turn(None, 'completed', 'Deployed.'))  # the companion's own send
    tasks.tick(t)
    assert 'Deployed.' in fresh_bot.text() and '6832' not in fresh_bot.text()
    assert [(i['kind'], i['to'], i['text']) for i in ledger.items(t)] == [('final', 'thread', 'Deployed.')]


def test_the_latest_ask_is_the_owners_only_when_they_typed_it_in_t3(t3_rows):
    def ask(n, by, source, text):
        payload = {'createdBy': by, 'creationSource': source, 'text': text}
        t3_rows.add(
            Message(
                message_id=f'm{n}',
                thread_id='T1',
                role='user',
                streaming=0,
                created_at=f'2026-12-02T15:5{n}:00Z',
                payload=payload,
            )
        )
        t3_rows.commit()
        return t3.snapshot('T1', '9999')['typed']

    assert ask(0, 'agent', 'mcp', 'find his logs') is None  # the companion's ask
    assert ask(1, 'user', 'mobile', 'Why the PR title change') == 'Why the PR title change'
    assert ask(2, 'agent', 'server', 'Update on pull request #6832') == 'Why the PR title change'  # T3's own note
    assert ask(3, 'agent', 'mcp', 'Meanwhile in the Slack thread: deploy') is None
