import resumer

NOW = 1_800_000_000.0


def stopped(run, resets_at, at=NOW - 7200, thread=None):
    return {'thread': thread or f't-{run}', 'run': run, 'stopped': at, 'resets_at': resets_at}


def test_a_chat_is_nudged_once_its_limit_has_reset_and_only_once(monkeypatch, tmp_path):
    monkeypatch.setattr(resumer, 'DONE', str(tmp_path / 'state' / 'done.json'))
    chats = [
        stopped('r1', NOW - 100),  # reset 100 s ago: due
        stopped('r2', NOW - 30),  # within the 90 s margin: not yet
        stopped('r3', NOW + 500),  # resets in a little over 8 min
        stopped('r4', None, at=NOW - 3700),  # nothing says when: an hour after it stopped
        stopped('r5', None, at=NOW - 600),
    ]
    sent = []
    send = lambda thread: sent.append(thread) or (True, '')  # noqa: E731
    assert resumer.tick(NOW, ask=lambda: chats, send=send) == ['t-r1', 't-r4']
    assert resumer.tick(NOW + 30, ask=lambda: chats, send=send) == []  # never twice for the same stopped run
    assert resumer.tick(NOW + 600, ask=lambda: chats, send=send) == ['t-r2', 't-r3']
    again = [*chats, stopped('r6', NOW + 600 - 200, thread='t-r1')]  # hit the limit again: a new run, a new nudge
    assert resumer.tick(NOW + 600, ask=lambda: again, send=send) == ['t-r1']
    assert sent == ['t-r1', 't-r4', 't-r2', 't-r3', 't-r1']


def test_a_failed_send_is_tried_again_and_t3_not_answering_changes_nothing(monkeypatch, tmp_path):
    monkeypatch.setattr(resumer, 'DONE', str(tmp_path / 'done.json'))
    chats = [stopped('r1', NOW - 100)]
    assert resumer.tick(NOW, ask=lambda: chats, send=lambda t: (False, 'server down')) == []
    assert resumer.tick(NOW + 60, ask=lambda: chats, send=lambda t: (True, '')) == ['t-r1']
    assert resumer.tick(NOW + 120, ask=lambda: None, send=lambda t: (True, '')) == []


def test_old_nudges_are_forgotten(monkeypatch, tmp_path):
    monkeypatch.setattr(resumer, 'DONE', str(tmp_path / 'done.json'))
    resumer._save({'old': NOW - resumer.KEEP_S - 1, 'new': NOW - 60})
    resumer.tick(NOW, ask=list, send=lambda t: (True, ''))
    assert resumer._load() == {'new': NOW - 60}
