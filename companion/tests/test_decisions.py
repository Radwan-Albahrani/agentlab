import threading

import pytest
from conftest import agent_sends, click, to_salah

from bot import decisions, ledger, state
from bot.fsm import DECISION, IllegalStateError

APPROVAL = {'type': 'approval', 'action': 'Give Salah access', 'details': 'To the invoices folder.', 'reply': 'Done'}


def only(t):
    (row,) = [r for r in decisions.rows() if r['task'] == state.key_of(t)]
    return row


def test_what_waits_on_the_owner_is_listed_with_the_cards_words(errand):
    t, _, _ = errand
    agent_sends(t, APPROVAL)
    row = only(t)
    assert (row['kind'], row['state'], row['title'], row['who']) == (
        'approval',
        'waiting',
        'Give Salah access',
        'Salah',
    )
    assert (row['yes'], row['no']) == ('Approve', 'Reject')
    assert (
        'To the invoices folder.' in row['body'] and ':raised_hand:' not in row['body']
    )  # the hub draws its own marks


def test_a_yes_from_the_hub_runs_the_buttons_own_handler(errand, fresh_bot):
    t, _, followed = errand
    agent_sends(t, APPROVAL)
    row = only(t)
    decisions.answer(row['id'], True)
    (it,) = [i for i in ledger.items(t) if i['kind'] == 'approval']
    assert it['state'] == 'approved' and followed[0].startswith('APPROVED')  # as if the button was pressed
    card = fresh_bot.updates[-1]  # the card in Slack: its buttons gone, saying who decided
    assert 'Approved' in str(card) and 'errand_approve' not in str(card)
    done = only(t)
    assert (done['state'], done['result']) == ('approved', 'Approve: done.')


def test_a_no_from_the_hub_sends_nothing(errand):
    t, _, followed = errand
    agent_sends(t, APPROVAL)
    decisions.answer(only(t)['id'], False)
    assert [i['state'] for i in ledger.items(t) if i['kind'] == 'approval'] == ['rejected']
    assert followed[0].startswith('REJECTED') and only(t)['state'] == 'declined'


def test_one_decided_in_the_chat_app_first_is_stale_and_nothing_more_happens(errand, fresh_bot):
    t, _, followed = errand
    agent_sends(t, APPROVAL)
    row = only(t)
    click(fresh_bot, 'errand_reject')  # the owner tapped Reject in Slack before the hub's yes arrived
    decisions.answer(row['id'], True)
    assert [i['state'] for i in ledger.items(t) if i['kind'] == 'approval'] == ['rejected']
    assert len(followed) == 1 and followed[0].startswith('REJECTED')
    assert only(t)['state'] == 'stale'


def test_a_reply_waiting_to_go_out_is_sent_from_the_hub(errand, fresh_bot):
    t, _, _ = errand
    agent_sends(t, to_salah('Here are the invoices.'))
    row = only(t)
    assert (row['kind'], row['title'], row['yes']) == ('reply', 'Send to Salah?', 'Send to Salah')
    decisions.answer(row['id'], True)
    assert ledger.items(t)[-1]['state'] == 'sent'
    assert any(m['channel'] == 'D_U_SALAH' for m in fresh_bot.messages)


def test_an_answer_that_fails_waits_again_saying_why_and_can_be_retried(errand, monkeypatch):
    t, _, followed = errand
    agent_sends(t, APPROVAL)
    row = only(t)
    real = decisions.errands.decide

    def broken(*a):
        raise RuntimeError('Slack is down')

    monkeypatch.setattr(decisions.errands, 'decide', broken)
    decisions.answer(row['id'], True)
    again = only(t)
    assert again['state'] == 'waiting' and 'Slack is down' in again['result']  # the owner can answer again
    monkeypatch.setattr(decisions.errands, 'decide', real)
    decisions.answer(row['id'], True)
    assert only(t)['state'] == 'approved' and followed[0].startswith('APPROVED')


def test_listing_decisions_never_waits_for_the_state_lock(errand):
    """The publish beat lists them while holding its writing lock; publish.now() takes the state lock and then the
    writing lock. Had rows() waited for the state lock, the two would wait on each other forever (it froze Leafy)."""
    t, _, _ = errand
    agent_sends(t, APPROVAL)
    listed = []
    with state.lock:  # another thread holds it, as publish.now() does
        reader = threading.Thread(target=lambda: listed.append(decisions.rows()))
        reader.start()
        reader.join(timeout=5)
    assert not reader.is_alive(), 'rows() blocked on the state lock'
    assert [r['title'] for r in listed[0]] == ['Give Salah access']


def test_a_decision_moves_only_along_its_machine():
    assert DECISION.to('waiting', 'deciding') == 'deciding'
    with pytest.raises(IllegalStateError):
        DECISION.to('waiting', 'approved')  # never decided without the hub's answer being taken first
    with pytest.raises(IllegalStateError):
        DECISION.to('approved', 'declined')
