import json
import time

import pytest
from conftest import load_script, t3_db
from sqlalchemy import Engine, event

import t3state
from t3schema import Run, Thread, TurnItem, epoch
from t3schema import stamp as t3_stamp

agent_t3 = load_script('agent-t3')


def stamp(t):
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(t))


def thread(tid, wt, **payload):
    deleted = payload.pop('deleted', None)
    return Thread(thread_id=tid, deleted_at=deleted, payload={'worktreePath': wt and f'/w/{wt}', **payload})


@pytest.fixture
def queries():
    """Every SQL statement the code under test sends."""
    seen = []

    def count(conn, cursor, statement, *_):
        seen.append(statement)

    event.listen(Engine, 'before_cursor_execute', count)
    yield seen
    event.remove(Engine, 'before_cursor_execute', count)


def test_busy_means_a_run_with_no_end_time_and_no_finished_status(tmp_path):
    db = t3_db(
        tmp_path / 's.db',
        Run(run_id='r1', thread_id='t', status='completed'),
        Run(run_id='r2', thread_id='t', status='some_new_status', completed_at='2026-11-04T11:48:15.816Z'),
    )
    with t3state.reading(db) as s:
        assert not t3state.busy(s)
    db = t3_db(tmp_path / 'b.db', Run(run_id='r1', thread_id='t', status='running'))
    with t3state.reading(db) as s:
        assert t3state.busy(s)


def test_inflight_is_every_run_without_a_finished_status(tmp_path):
    db = t3_db(
        tmp_path / 's.db',
        Run(run_id='r1', thread_id='t1', status='running'),
        Run(run_id='r2', thread_id='t2', status='completed'),
        Run(run_id='r3', thread_id='t1', status='odd', completed_at='2026-11-04T11:48:15.816Z'),
        Run(run_id='r4', thread_id='t3', status=None),  # SQL: null is not "not in"
    )
    with t3state.reading(db) as s:
        assert sorted(t3state.inflight(s)) == [('r1', 't1'), ('r3', 't1')]


ENDED = '2026-11-04T11:48:15.816Z'
# chat -> (status, end time) of its one run: every way T3 leaves a run, read the same before and after a refactor
RUNS = {
    'running': ('running', None),
    'queued': ('queued', None),
    'waiting': ('waiting', None),
    'cancelled-open': ('cancelled', None),
    'interrupted-open': ('interrupted', None),
    'odd-open': ('some_new_status', None),
    'null-open': (None, None),
    'completed': ('completed', ENDED),
    'failed': ('failed', ENDED),
    'running-ended': ('running', ENDED),
}
OPEN = {'running', 'queued', 'waiting', 'cancelled-open', 'interrupted-open', 'odd-open', 'null-open'}


def runs_of(*chats):
    return [Run(run_id=f'r-{c}', thread_id=c, status=RUNS[c][0], completed_at=RUNS[c][1]) for c in chats]


def test_golden_every_question_on_every_run_state(tmp_path):
    busy = set()
    for chat in RUNS:
        with t3state.reading(t3_db(tmp_path / f'{chat}.db', *runs_of(chat))) as s:
            if t3state.busy(s):
                busy.add(chat)
    assert busy == {'running', 'queued', 'waiting', 'odd-open'}  # no end time and no finished status
    db = t3_db(tmp_path / 'all.db', *runs_of(*RUNS), *(thread(c, c) for c in RUNS))
    with t3state.reading(db) as s:
        assert {t for _, t in t3state.inflight(s)} == {'running', 'queued', 'waiting', 'odd-open', 'running-ended'}
        ended = t3state.worktrees(s)
    assert ended == {f'/w/{c}': None if c in OPEN else 1793792895.816 for c in RUNS}  # no end time: still live


def test_golden_t3_times_read_as_epoch_seconds_and_written_in_t3s_format():
    assert epoch('2026-11-15T22:54:00Z') == 1794783240.0
    assert epoch(ENDED) == epoch('2026-11-04T11:48:15.816+00:00') == 1793792895.816
    assert epoch('') == epoch(None) == epoch(42) == 0
    assert t3_stamp(1794783240.0) == '2026-11-15T22:54:00.000Z'
    assert t3_stamp(1793792895.816) == ENDED
    assert abs(epoch(t3_stamp()) - time.time()) < 2


def test_worktrees_say_when_their_chats_finished_in_two_queries(tmp_path, queries):
    now = int(time.time())
    old, fresh = now - 20 * 3600, now - 3600
    db = t3_db(
        tmp_path / 's.db',
        thread('t1', 'done', settledAt=stamp(old)),
        thread('t2', 'recent', settledAt=stamp(fresh)),
        thread('t3', 'live', settledAt=None),
        thread('t4', 'delegated', settledAt=None),
        thread('t5', 'delegated-now', settledAt=None),
        thread('t6', 'shared', settledAt=stamp(old)),
        thread('t7', 'shared', settledAt=None),
        thread('t8', 'shared', settledAt=stamp(fresh)),
        thread('t9', 'gone', settledAt=None, deleted=stamp(old)),
        thread('t10', 'reopened', settledAt=stamp(old), unsettledAt=stamp(fresh)),
        thread('t11', None),
        Run(run_id='r1', thread_id='t3', status='running'),
        Run(run_id='r2', thread_id='t4', completed_at=stamp(old)),
        Run(run_id='r3', thread_id='t4', completed_at=stamp(old)),
        Run(run_id='r4', thread_id='t5', completed_at=stamp(old)),
        Run(run_id='r5', thread_id='t5', completed_at=stamp(fresh)),
        Run(run_id='r6', thread_id='t7', status='running'),
    )
    queries.clear()
    with t3state.reading(db) as s:
        got = t3state.worktrees(s)
    assert got == {
        '/w/done': old,
        '/w/recent': fresh,
        '/w/live': None,
        '/w/delegated': old,
        '/w/delegated-now': fresh,
        '/w/shared': None,  # one live chat keeps it, whichever comes first
        '/w/gone': old,
        '/w/reopened': None,
    }
    assert len(queries) == 2


def test_a_chats_worktrees_include_its_workers_and_wait_for_every_chat_on_them(tmp_path):
    old = int(time.time()) - 3600
    lead = {'lineage': {'parentThreadId': 'lead'}}
    db = t3_db(
        tmp_path / 's.db',
        thread('lead', 'review', settledAt=stamp(old)),
        thread('w1', 'review', settledAt=stamp(old), **lead),  # a worker in the lead's worktree
        thread('w2', 'lane', **lead),
        thread('w3', 'deep', parentThreadId='w2'),  # a worker's worker (older T3's field)
        thread('other', 'lane', settledAt=None),  # another chat still in w2's worktree
        thread('x', 'unrelated', settledAt=stamp(old)),
        Run(run_id='r1', thread_id='w2', completed_at=stamp(old)),
        Run(run_id='r2', thread_id='w3', completed_at=stamp(old)),
        Run(run_id='r3', thread_id='other', status='running'),
    )
    with t3state.reading(db) as s:
        assert t3state.chat_worktrees(s, 'lead') == {'/w/review': old, '/w/lane': None, '/w/deep': old}
        assert t3state.chat_worktrees(s, 'nobody') == {}


POOL = (
    'API Error: Server is temporarily limiting requests (not your usage limit) · No account can serve this request for '
    'claude-opus-5-5: all 2 accounts are at their quota or rate limit. Quota resets in 2h 37m.'
)
NO_RESET = {'class': 'usage_limit', 'message': 'Claude API rate limit reached. Try again later.', 'resetAt': None}


def item(tid, run, n, typ, **payload):
    return TurnItem(turn_item_id=f'{run}-{n}', thread_id=tid, ordinal=n, type=typ, payload={'runId': run, **payload})


def test_chats_a_usage_limit_stopped_with_their_reset_read_from_the_chats_words(tmp_path, queries):
    now = time.time()
    stop, old = now - 600, now - 2 * 86400
    db = t3_db(
        tmp_path / 's.db',
        thread('pooled', 'a'),
        Run(run_id='p1', thread_id='pooled', status='completed', completed_at=stamp(stop - 60)),
        Run(run_id='p2', thread_id='pooled', status='failed', completed_at=stamp(stop)),
        Run(run_id='p3', thread_id='pooled', status='queued'),  # a worker's report T3 holds behind the paused turn
        item('pooled', 'p2', 1, 'assistant_message', text=POOL),
        item('pooled', 'p2', 2, 'error', failure=NO_RESET),
        thread('notice', 'b'),
        Run(run_id='n1', thread_id='notice', status='completed', completed_at=stamp(stop)),
        item('notice', 'n1', 1, 'assistant_message', text="You've hit your 5-hour limit · resets in 1h 5m"),
        thread('going', 'c'),  # stopped, but someone already started it again
        Run(run_id='g1', thread_id='going', status='failed', completed_at=stamp(stop)),
        Run(run_id='g2', thread_id='going', status='running'),
        item('going', 'g1', 1, 'error', failure=NO_RESET),
        thread('crashed', 'd'),  # failed on something else
        Run(run_id='c1', thread_id='crashed', status='failed', completed_at=stamp(stop)),
        item('crashed', 'c1', 1, 'error', failure={'class': 'provider_error', 'message': 'overloaded'}),
        thread('stale', 'e'),
        Run(run_id='s1', thread_id='stale', status='failed', completed_at=stamp(old)),
        item('stale', 's1', 1, 'error', failure=NO_RESET),
        thread('archived', 'f', archivedAt=stamp(stop)),
        Run(run_id='a1', thread_id='archived', status='failed', completed_at=stamp(stop)),
        item('archived', 'a1', 1, 'error', failure=NO_RESET),
    )
    queries.clear()
    with t3state.reading(db) as s:
        got = sorted(t3state.limited(s, now), key=lambda x: x['thread'])
    at = epoch(stamp(stop))
    assert got == [
        {'thread': 'notice', 'title': '', 'run': 'n1', 'stopped': at, 'resets_at': at + 3900},
        {'thread': 'pooled', 'title': '', 'run': 'p2', 'stopped': at, 'resets_at': at + 2 * 3600 + 37 * 60},
    ]
    assert len(queries) == 2


def test_a_chat_paused_on_a_usage_limit_keeps_its_worktree_live_for_the_janitor(tmp_path):
    stop = time.time() - 3 * 86400  # past the resumer's day, within the week a weekly limit can last
    db = t3_db(
        tmp_path / 's.db',
        thread('paused', 'map', settledAt=None),
        Run(run_id='p1', thread_id='paused', status='failed', completed_at=stamp(stop)),
        item('paused', 'p1', 1, 'error', failure=NO_RESET),
        thread('ended', 'old', settledAt=None),
        Run(run_id='e1', thread_id='ended', status='completed', completed_at=stamp(stop)),
        item('ended', 'e1', 1, 'assistant_message', text='Done: the map is merged.'),
    )
    assert t3state.answer('worktrees', db) == {'/w/map': None, '/w/old': epoch(stamp(stop))}
    with t3state.reading(db) as s:
        assert t3state.limited(s, time.time()) == []  # too old for the resumer to say continue
    assert t3state.answer('worktrees-of', db, 'paused') == {'/w/map': None}


def test_the_command_answers_in_json_and_no_database_means_no_chats(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(t3state, 'DB', str(tmp_path / 'missing.sqlite'))
    for question, want in (('busy', False), ('inflight', []), ('worktrees', None), ('limited', [])):
        assert agent_t3.main([question]) == 0
        assert json.loads(capsys.readouterr().out) == want
    monkeypatch.setattr(t3state, 'DB', t3_db(tmp_path / 's.db', Run(run_id='r1', thread_id='t1', status='running')))
    assert agent_t3.main(['inflight']) == 0
    assert json.loads(capsys.readouterr().out) == [['r1', 't1']]
    assert agent_t3.main(['busy']) == 0
    assert json.loads(capsys.readouterr().out) is True


def test_an_unreadable_database_or_question_exits_non_zero(tmp_path, monkeypatch, capsys):
    bad = tmp_path / 'bad.sqlite'
    bad.write_text('not a database')
    monkeypatch.setattr(t3state, 'DB', str(bad))
    assert t3state.main(['busy']) == 1
    assert t3state.main(['what']) == 2
    assert t3state.main(['worktrees-of']) == 2  # needs the chat
    assert t3state.main(['busy', 'x']) == 2
    assert capsys.readouterr().out == ''
