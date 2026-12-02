import json
import os
import shutil

import pytest
from conftest import OWNER, ROUTE, agent_sends, click, press, receive, set_settings, to_salah

from bot import decisions, drafts, inbox, ledger, machine, outbox, publish, reviews, state, tasks
from bot.fsm import DECISION, IllegalStateError
from bot.state import key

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


def test_a_decision_moves_only_along_its_machine():
    assert DECISION.to('waiting', 'deciding') == 'deciding'
    with pytest.raises(IllegalStateError):
        DECISION.to('waiting', 'approved')  # never decided without the hub's answer being taken first
    with pytest.raises(IllegalStateError):
        DECISION.to('approved', 'declined')


# --- one table of every decision on the owner: the hub's row, the card's buttons, the task's waiting word -----------
# The hub's words and the card's differ on purpose in places (Send login / Send login to Salah): pinned, not merged.

ROWS = {  # kind -> (hub row: kind, title, yes, no), (card buttons: action id, label), the task card's waiting word
    'approval': (
        ('approval', 'Give Salah access', 'Approve', 'Reject'),
        [('errand_approve', 'Approve'), ('errand_reject', 'Reject')],
        'approval',
    ),
    'credential': (
        ('login', 'Send Salah their login?', 'Send login', "Don't send"),
        [('cred_send', 'Send login to Salah'), ('cred_skip', "Don't send")],
        'login',
    ),
    'reply': (
        ('reply', 'Send to Salah?', 'Send to Salah', "Don't send"),
        [('reply_send', 'Send to Salah'), ('reply_skip', "Don't send")],
        'send',
    ),
    'post': (
        ('post', 'Post this?', 'Post it', "Don't post"),
        [('post_send', 'Post it'), ('post_skip', "Don't post")],
        'post',
    ),
    'post to people': (
        ('post', 'Send this?', 'Send it', "Don't send"),
        [('post_send', 'Send it'), ('post_skip', "Don't send")],
        'post',
    ),
    'edit': (
        ('edit', 'Edit your message?', 'Edit it', "Don't edit"),
        [('post_send', 'Edit it'), ('post_skip', "Don't edit")],
        'post',
    ),
    'ask': (
        ('request', 'Salah asks', 'Approve', 'Decline'),
        [('inbox_approve', 'Approve'), ('inbox_decline', 'Decline')],
        None,
    ),
    'draft': (
        ('draft', 'Product update: Weekly', 'Post it', 'Discard'),
        [('draft_post', 'Post to the channel'), ('draft_discard', 'Discard')],
        None,
    ),
}


def own_task():
    """The owner's own task in #ask-tech, its turn running, previews on."""
    t = state.new_task('C_TECH', '300.1', 'T1', 'logo', 'C_TECH-300.1', '300.1', None, ROUTE, party=machine.party_of())
    machine.begin_turn(t, 'owner', 'thread')
    os.makedirs(os.path.join(outbox.OUTBOX, t['outbox']), exist_ok=True)
    return t


def card_buttons(bot, ts):
    """The buttons the card `ts` shows now (its last update, else as posted)."""
    versions = [m for m in bot.updates if m['ts'] == ts] or [bot.messages[int(float(ts)) - 1]]
    return [
        (e['action_id'], e['text']['text'])
        for b in versions[-1].get('blocks') or []
        if b.get('type') == 'actions'
        for e in b['elements']
    ]


@pytest.fixture
def waiting(errand, fresh_bot, monkeypatch, t3_quiet):
    """Make one decision of a kind wait on the owner: -> fn(kind) -> (decision id, its card's ts, its task or None)."""
    errand_task, _, _ = errand

    def make(kind):
        if kind in ('approval', 'credential', 'reply'):
            raw = {
                'approval': APPROVAL,
                'credential': {
                    'type': 'credential',
                    'service': 'ExampleApp',
                    'username': 'salah',
                    'password': 'x' * 12,
                },
                'reply': to_salah('Here are the invoices.'),
            }[kind]
            agent_sends(errand_task, raw)
            it = ledger.pending(errand_task)[-1]
            return f'item|{state.key_of(errand_task)}|{it["id"]}', it['card']['ts'], errand_task
        if kind in ('post', 'post to people', 'edit'):
            t = own_task()
            to = 'Ali' if kind == 'post to people' else '#random'
            agent_sends(t, {'type': 'message', 'to': to, 'text': 'Deploy freeze on Thursday.'})
            if kind == 'edit':
                click(fresh_bot, 'post_send')
                agent_sends(t, {'type': 'edit', 'id': ledger.items(t)[-1]['id'], 'text': 'Freeze moved to Friday.'})
            it = ledger.pending(t)[-1]
            return f'item|{state.key_of(t)}|{it["id"]}', it['card']['ts'], t
        if kind == 'ask':
            set_settings({'requests_channel': 'C_REQ'})
            monkeypatch.setattr(tasks, 'start', lambda *a, **kw: None)
            monkeypatch.setattr(reviews, 'from_slack', lambda *a, **kw: False)
            receive({'channel': 'C_REQ', 'ts': '90.1', 'user': 'U_SALAH', 'text': '<@BCOMPANION> a bigger logo'}, True)
            k = key('C_REQ', '90.1')
            return f'ask|{k}', inbox.asks()[k]['card'], None
        d = os.path.join(drafts.DRAFTS, 'weekly')
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, 'update.md'), 'w') as f:
            f.write('**News**')
        with open(os.path.join(d, 'ready.json'), 'w') as f:
            json.dump({'title': 'Weekly', 'revision': 1}, f)
        drafts.tick()
        return 'draft|weekly', state.state['drafts']['weekly']['buttons'], None

    yield make
    shutil.rmtree(os.path.join(drafts.DRAFTS, 'weekly'), ignore_errors=True)


@pytest.mark.parametrize('kind', ROWS)
def test_every_decision_reads_the_same_on_the_hub_the_card_and_the_task(waiting, fresh_bot, kind):
    row_words, buttons, word = ROWS[kind]
    id_, card, task = waiting(kind)
    (row,) = [r for r in decisions.rows() if r['id'] == id_]
    assert (row['kind'], row['title'], row['yes'], row['no']) == row_words
    assert card_buttons(fresh_bot, card) == buttons
    if task is not None:
        assert publish.card(state.key_of(task), task)['waiting'] == word


@pytest.mark.parametrize('kind', ROWS)
def test_a_hub_answer_on_every_kind_runs_its_buttons_handler(waiting, fresh_bot, kind):
    id_, card, _ = waiting(kind)
    approve = kind != 'draft'  # posting a draft uploads to the channel: test_drafts covers that
    decisions.answer(id_, approve)
    (row,) = [r for r in decisions.rows() if r['id'] == id_]
    assert row['state'] == ('approved' if approve else 'declined')
    assert card_buttons(fresh_bot, card) == []  # the handler took the card's buttons off, as a press does


# --- "Change it…": one line back instead of a yes or no -------------------------------------------------------------

CHANGEABLE = {'approval', 'reply', 'post', 'post to people', 'edit', 'draft'}  # not a login, not someone's ask


@pytest.mark.parametrize('kind', ROWS)
def test_only_the_kinds_it_can_redo_take_a_change(waiting, kind):
    id_, _, _ = waiting(kind)
    (row,) = [r for r in decisions.rows() if r['id'] == id_]
    assert row['change'] is (kind in CHANGEABLE)
    if kind not in CHANGEABLE:
        decisions.change(id_, 'shorter')
        (row,) = [r for r in decisions.rows() if r['id'] == id_]
        assert row['state'] == 'waiting' and 'cannot take a change' in row['result']  # still on the owner


def test_a_change_to_a_draft_revises_it_and_its_next_revision_waits_again(waiting, fresh_bot, monkeypatch):
    started = []
    monkeypatch.setattr(
        drafts.t3, 'start_thread', lambda project, title, message, fast=False: started.append(message) or ('T', '')
    )
    id_, card, _ = waiting('draft')
    decisions.change(id_, 'Make it shorter')
    assert 'Make it shorter' in started[0]  # the revision's chat got the owner's line
    assert card_buttons(fresh_bot, card) == []
    (row,) = [r for r in decisions.rows() if r['id'] == id_]
    assert (row['state'], row['result']) == ('declined', 'Changed: Make it shorter')
    ready = os.path.join(drafts.DRAFTS, 'weekly', 'ready.json')
    with open(ready, 'w') as f:
        json.dump({'title': 'Weekly', 'revision': 2}, f)
    os.utime(ready, (os.path.getmtime(ready) + 10,) * 2)
    drafts.tick()  # the agent wrote revision 2
    (row,) = [r for r in decisions.rows() if r['id'] == id_]
    assert (row['state'], row['result']) == ('waiting', '')  # a new decision on the new revision


def test_a_change_to_a_reply_tells_the_agent_and_replaces_the_item(waiting, errand, fresh_bot):
    _, _, followed = errand
    id_, card, t = waiting('reply')
    decisions.change(id_, 'Mention the March invoice too')
    it = ledger.items(t)[-1]
    assert (it['state'], it['note']) == ('replaced', 'Changed: Mention the March invoice too')
    assert followed[-1].startswith('CHANGE') and 'Mention the March invoice too' in followed[-1]
    assert 'your reply to Salah' in followed[-1]
    assert card_buttons(fresh_bot, card) == []
    (row,) = [r for r in decisions.rows() if r['id'] == id_]
    assert (row['state'], row['result']) == ('declined', 'Changed: Mention the March invoice too')
    assert not [r for r in decisions.waiting() if r['id'] == id_]


def test_a_change_to_one_already_decided_changes_nothing(waiting, errand, fresh_bot):
    _, _, followed = errand
    id_, _, t = waiting('approval')
    click(fresh_bot, 'errand_reject')  # decided in Slack before the hub's change arrived
    decisions.change(id_, 'Only read access')
    assert [i['state'] for i in ledger.items(t) if i['kind'] == 'approval'] == ['rejected']
    assert len(followed) == 1 and followed[0].startswith('REJECTED')
    (row,) = [r for r in decisions.rows() if r['id'] == id_]
    assert row['state'] == 'stale' and 'no longer waiting' in row['result'] and 'Nothing was changed' in row['result']


# --- owner buttons: anyone else's press changes nothing ----------------------------------------------------------------

OWNER_BUTTONS = [
    'errand_approve', 'errand_reject', 'errand_stop', 'reply_send', 'reply_skip', 'cred_send', 'cred_skip',
    'post_send', 'post_skip', 'inbox_approve', 'inbox_decline', 'draft_post', 'draft_discard', 'poll_close',
]  # fmt: skip


class Watched(dict):
    """A state record that notes every key looked up in it: a press that was let through looks something up."""

    def __init__(self, seen):
        super().__init__()
        self.seen = seen

    def get(self, k, default=None):
        self.seen.append(k)
        return super().get(k, default)

    def __contains__(self, k):
        self.seen.append(k)
        return super().__contains__(k)

    def items(self):
        self.seen.append('*')
        return super().items()


def watched_press(monkeypatch, action, user):
    """Press `action` as `user` with every record it could act on watched; -> the keys it looked up."""
    seen = []
    for k in ('tasks', 'polls', 'drafts', 'inbox'):
        monkeypatch.setitem(state.state, k, Watched(seen))
    press(
        {
            'user': {'id': user},
            'actions': [{'action_id': action, 'value': 'C1:1.0'}],
            'channel': {'id': 'C1'},
            'message': {'ts': '1.0'},
        }
    )
    return seen


@pytest.mark.parametrize('action', OWNER_BUTTONS)
def test_an_owner_button_pressed_by_anyone_else_changes_nothing(monkeypatch, fresh_bot, action):
    assert watched_press(monkeypatch, action, 'U_SALAH') == []
    assert not fresh_bot.messages and not fresh_bot.updates
    assert watched_press(monkeypatch, action, OWNER)  # the owner's press is let through
