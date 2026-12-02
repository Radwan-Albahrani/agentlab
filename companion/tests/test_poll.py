"""The main poll's pass (bot/main.py): which tasks it looks at, and how a slow pass says where its time went."""

import time

from conftest import ROUTE

from bot import machine, main, reviews, state, t3db, tasks

DAY = 86400


def a_task(ts, start, ended='', running=False):
    t = state.new_task('C9', ts, f'T{ts}', 'Check', 'x', ts, None, ROUTE, party=machine.party_of())
    machine.begin_turn(t, 'owner', 'thread')
    if not running:
        machine.end_turn(t, 'answered')
    t.update(start=t3db.stamp(start), ended=ended and t3db.stamp(ended))
    return t


def test_old_finished_tasks_are_left_out_of_each_pass(monkeypatch):
    now = time.time()
    a_task('1.1', now - 10 * DAY, now - 10 * DAY)  # long done
    a_task('2.1', now - 10 * DAY, now - DAY)  # old, but its last turn ended yesterday
    a_task('3.1', now - DAY)  # done, started yesterday: T3 may run it again
    a_task('4.1', now - 30 * DAY, running=True)  # an old task with a new turn
    ticked = []
    monkeypatch.setattr(tasks, 'tick', lambda t: ticked.append(t['thread_ts']))
    p = main.poll_once()
    assert ticked == ['2.1', '3.1', '4.1'] and p.tasks == 3


def test_a_slow_pass_says_which_step_took_its_time(monkeypatch):
    now = time.time()
    a_task('1.1', now, running=True)
    a_task('2.1', now, running=True)
    monkeypatch.setattr(reviews, 'tick', lambda: time.sleep(0.3))
    monkeypatch.setattr(tasks, 'tick', lambda t: time.sleep(0.2 if t['thread_ts'] == '2.1' else 0))
    said = main.poll_once().summary()
    assert said.startswith('reviews 0.3 s, ') and 'tasks 0.2 s (slowest C9:2.1: 0.2 s)' in said, said
