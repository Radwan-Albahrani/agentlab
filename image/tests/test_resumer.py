import pytest
import resumer

NOW = 1_800_000_000.0


@pytest.fixture(autouse=True)
def record(monkeypatch, tmp_path):
    monkeypatch.setattr(resumer, 'NUDGES', str(tmp_path / 'state' / 'nudges.json'))


def stopped(run, resets_at, at=NOW - 7200, thread=None):
    return {'thread': thread or f't-{run}', 'title': f'Chat {run}', 'run': run, 'stopped': at, 'resets_at': resets_at}


def states():
    return {n['run']: n['state'] for n in resumer.listing(NOW)}


def test_each_stopped_chat_is_nudged_a_minute_after_its_reset_and_only_once():
    chats = [
        stopped('r1', NOW - 61),  # reset a minute ago: due
        stopped('r2', NOW - 30),  # within the minute's leeway: not yet
        stopped('r3', NOW + 500),
        stopped('r4', None, at=NOW - 3700),  # nothing says when: an hour after it stopped
        stopped('r5', None, at=NOW - 600),
    ]
    sent = []
    send = lambda thread: sent.append(thread) or (True, '')  # noqa: E731
    assert resumer.tick(NOW, ask=lambda: chats, send=send) == ['t-r1', 't-r4']
    assert states() == {'r1': 'sent', 'r2': 'scheduled', 'r3': 'scheduled', 'r4': 'sent', 'r5': 'scheduled'}
    assert resumer.tick(NOW + 30, ask=lambda: chats, send=send) == ['t-r2']  # never twice for a stopped run
    assert resumer.tick(NOW + 600, ask=lambda: chats, send=send) == ['t-r3']
    again = [*chats, stopped('r6', NOW + 400, thread='t-r1')]  # hit the limit again: a new run, a new nudge
    assert resumer.tick(NOW + 600, ask=lambda: again, send=send) == ['t-r1']
    assert sent == ['t-r1', 't-r4', 't-r2', 't-r3', 't-r1']
    r3 = next(n for n in resumer.listing(NOW) if n['run'] == 'r3')
    assert (r3['title'], r3['due'], r3['by'], r3['tries']) == ('Chat r3', NOW + 560, 'schedule', 1)


def test_a_chat_started_again_some_other_way_drops_its_nudge():
    resumer.tick(NOW, ask=lambda: [stopped('r1', NOW + 600)], send=lambda t: (True, ''))
    assert resumer.tick(NOW + 60, ask=list, send=lambda t: pytest.fail('sent')) == []
    (n,) = resumer.listing(NOW)
    assert (n['state'], n['note']) == ('dropped', 'started again before it was due')


def test_a_refused_send_is_tried_again_each_pass_then_given_up():
    chats = [stopped('r1', NOW - 100)]
    refuse = lambda t: (False, 'server down')  # noqa: E731
    for i in range(resumer.MAX_TRIES):
        resumer.tick(NOW + 60 * i, ask=lambda: chats, send=refuse)
        assert states() == {'r1': 'failed'}
    resumer.tick(NOW + 600, ask=lambda: chats, send=refuse)
    (n,) = resumer.listing(NOW)
    assert (n['state'], n['tries'], n['note']) == ('gave_up', resumer.MAX_TRIES, 'server down')


def test_t3_not_answering_changes_nothing():
    resumer.tick(NOW, ask=lambda: [stopped('r1', NOW + 600)], send=lambda t: (True, ''))
    assert resumer.tick(NOW + 60, ask=lambda: None, send=lambda t: (True, '')) == []
    assert states() == {'r1': 'scheduled'}


def test_nudge_now_from_the_hub_sends_a_scheduled_or_failed_one_at_once():
    resumer.tick(NOW, ask=lambda: [stopped('r1', NOW + 3600), stopped('r2', NOW - 100)], send=lambda t: (False, 'x'))
    sent = []
    assert resumer.nudge_now('r1', NOW + 5, send=lambda t: sent.append(t) or (True, '')) == (True, '')
    assert resumer.nudge_now('r2', NOW + 5, send=lambda t: (True, '')) == (True, '')  # failed: tried again
    n = {x['run']: x for x in resumer.listing(NOW)}
    assert sent == ['t-r1'] and n['r1']['state'] == 'sent' and n['r1']['by'] == 'hub' and n['r2']['state'] == 'sent'
    assert resumer.nudge_now('r1', NOW + 9) == (False, 'nothing is waiting to be nudged there')
    assert resumer.nudge_now('nope', NOW + 9)[0] is False


def test_the_nudge_says_the_limit_stopped_the_helpers_too_and_how_to_pick_them_up(monkeypatch):
    sent = []
    monkeypatch.setattr(resumer.t3tools, 'binary', lambda: 't3')
    monkeypatch.setattr(
        resumer.subprocess,
        'run',
        lambda cmd, input=None, **kw: sent.append((cmd, input)) or resumer.subprocess.CompletedProcess(cmd, 0, '', ''),
    )
    assert resumer._continue('T1') == (True, '')
    ((cmd, text),) = sent
    assert cmd == ['t3', 'thread', 'send', '--json', 'T1', '-'] and text.startswith('Continue: the usage limit')
    assert 'Nothing failed' in text and 'check each helper' in text and 'Do not take a helper' in text


def test_moves_outside_the_machine_are_refused_and_old_final_nudges_are_forgotten():
    resumer.tick(NOW, ask=lambda: [stopped('r1', NOW - 100)], send=lambda t: (True, ''))
    (n,) = resumer.listing(NOW)
    with pytest.raises(resumer.IllegalMoveError):
        resumer.move(n, 'scheduled', NOW)
    assert resumer.listing(NOW + resumer.KEEP_S + 1) == []
