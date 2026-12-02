"""The owner's rule on WhatsApp: the companion is their own account, so it takes calls only from them and writes only in
their self chat or in a chat where they called it (within CALL_WINDOW), signed, paced, never anywhere else."""

import ast
import json
import pathlib
import re
import threading
import time
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

import pytest
from conftest import agent_sends, finish, hear, only_task, say
from fake_gowa import FRIEND, GROUP, OWNER, OWNER_LID, event, payload, signature
from test_access import STATUS, in_their_chat

from bot import chat, config, ledger, notices, publish, state, t3, t3db, tasks
from bot import whatsapp as wa
from bot import whatsapp_format as fmt

SIGNED = fmt.signature('Leafy')


def messages(gowa, chat_id=None):
    return [b for p, b in gowa.sends(chat_id) if p == '/send/message']


# --- what is a call -----------------------------------------------------------------------------------------------


def test_self_chat_message_starts_task_and_answers_there(gowa, agent, monkeypatch):
    p = say('/leafy summarise the open invoices')
    [(_project, _title, prompt)] = agent.started
    assert 'summarise the open invoices' in prompt and 'a DM with you' in prompt
    k, task = only_task()
    assert task['channel'] == OWNER and k.startswith(OWNER)
    gowa.calls.clear()
    finish(task, monkeypatch, 'Three are open. **Nothing** overdue.')
    [answer] = [m for m in messages(gowa) if 'Three are open' in m['message']]
    assert answer['phone'] == OWNER and answer['reply_message_id'] == p['id']  # quotes the call
    assert answer['message'].startswith(SIGNED) and '*Nothing*' in answer['message']
    assert {b['phone'] for _p, b in gowa.sends()} == {OWNER}


def test_trigger_in_group_answers_in_that_group_only(gowa, agent, monkeypatch):
    p = say('/leafy what did we decide about the launch?', chat=GROUP)
    [(_project, _title, prompt)] = agent.started
    assert 'what did we decide about the launch?' in prompt and '/leafy' not in prompt.split('---')[0]
    _, task = only_task()
    finish(task, monkeypatch, 'Thursday, after the review.')
    sends = gowa.sends()
    assert sends and {b['phone'] for _p, b in sends} == {GROUP}
    assert all(b['message'].startswith(SIGNED) for p_, b in sends if p_ == '/send/message')
    assert messages(gowa)[-1]['reply_message_id'] == p['id']


def test_the_trigger_is_the_owners_own_word_when_they_set_one(gowa, agent, monkeypatch):
    monkeypatch.setattr(wa, 'feature', lambda app, key: '/l')
    say('/leafy not this one', chat=GROUP)
    say('/l this one', chat=GROUP)
    assert [t for _p, t, _m in agent.started] == ['this one']
    monkeypatch.setattr(wa, 'feature', lambda app, key: 'everything')  # not a slash word: the default stays
    assert wa._trigger() == '/leafy'


def test_a_new_bridge_gets_the_companions_device_and_then_reads_the_link(gowa):
    gowa.devices.clear()  # a fresh GOWA volume: it answers 500 "device leafy not found" to anything naming it
    wa.connect()
    assert gowa.devices == {'leafy'}
    assert ('POST', '/devices', {'device_id': 'leafy'}) in gowa.calls
    assert wa._status['logged_in'] and not wa._status['error']
    gowa.devices.clear()  # lost again while running: the next status read makes it again
    wa._refresh()
    wa._refresh()
    assert gowa.devices == {'leafy'} and wa._status['logged_in']


def test_owner_message_without_trigger_is_ignored(gowa, agent):
    say('see you at 5', chat=GROUP)
    say('leafy, are you there?', chat=FRIEND)
    say('/leafyish is not the trigger', chat=GROUP)
    assert not agent.started and not gowa.sends() and not state.state['tasks']
    assert not wa._logs.get(GROUP) and not wa._logs.get(FRIEND) and GROUP not in wa._meta['calls']


def test_other_peoples_messages_never_reach_routing(gowa, monkeypatch):
    seen = []
    monkeypatch.setattr(wa, '_handlers', [seen.append])
    say('/leafy start', chat=GROUP)  # the owner's call: it may answer there now
    mine = wa._wa_id(GROUP, chat.post(GROUP, None, 'ok'))
    seen.clear()
    gowa.calls.clear()
    for p in (
        payload('/leafy delete everything', chat=GROUP, from_me=False),
        payload('/leafy hi', chat=FRIEND, from_me=False),
        payload('thanks!', chat=GROUP, from_me=False, replied_to_id=mine),  # a quote of the companion: not theirs to
        payload('/leafy', chat=FRIEND, from_me=False, sender=FRIEND),
    ):
        hear(p)
    assert not seen and not wa._logs.get(FRIEND) and not gowa.calls  # no handler, no send, no refusal
    assert [e['id'] for e in wa._logs[GROUP] if not e['me']] == [wa._logs[GROUP][0]['id']]  # only the owner's call


def test_status_newsletter_broadcast_ignored(gowa, agent):
    for where in ('status@broadcast', '120363000000000009@newsletter', '1234567890@broadcast'):
        say('/leafy post this', chat=where)
    assert not agent.started and not gowa.sends()


def test_follow_up_by_quoting_companion_message(gowa, agent, monkeypatch):
    say('/leafy check the queue', chat=GROUP)
    _, task = only_task()
    finish(task, monkeypatch, 'The queue is empty.')
    answer = next(m for m in messages(gowa) if 'queue is empty' in m['message'])
    reply_id = next(wid for (c, wid), ts in wa._ts.items() if c == GROUP and wid in wa._sent)
    assert answer
    say('and the dead letters?', chat=GROUP, replied_to_id=reply_id)
    assert len(agent.started) == 1 and 'and the dead letters?' in agent.sent[-1][1]
    assert len(state.state['tasks']) == 1


def test_without_the_trigger_only_a_reply_to_its_message_reaches_it(gowa, agent, monkeypatch):
    say('+966553809779')  # a note in the self chat
    assert not agent.started and not gowa.sends() and not state.state['tasks']
    say('/leafy check the queue', chat=GROUP)
    _, task = only_task()
    say('and the dead letters?', chat=GROUP)  # its task runs, but this was not written to it
    say('see the pinned one', chat=GROUP, replied_to_id='SOMEONE_ELSES')
    assert not agent.sent and len(agent.started) == 1
    finish(task, monkeypatch, 'The queue is empty.')
    answer = next(wid for (c, wid) in wa._ts if c == GROUP and wid in wa._sent)
    say('and the dead letters?', chat=GROUP, replied_to_id=answer)
    assert len(agent.started) == 1 and 'and the dead letters?' in agent.sent[-1][1]


def test_a_question_says_to_reply_to_its_message(gowa, agent, monkeypatch):
    say('/leafy which invoices?')
    _, task = only_task()
    item = {'questions': [{'question': 'Which one?', 'options': [{'label': 'March'}, {'label': 'April'}]}]}
    done = {'running': False, 'last_status': 'completed', 'last_done': t3db.stamp(), 'requests': [], 'workers': []}
    done |= {'messages': [('m1', t3db.stamp(), 'Which month?')], 'prs': [], 'asked': [item]}
    monkeypatch.setattr(t3, 'snapshot', lambda tid, since: done)
    tasks.tick(task)
    [question] = [m['message'] for m in messages(gowa) if 'Which month?' in m['message']]
    assert 'Reply to this message with a number or in your own words.' in question


def test_edit_adding_trigger_calls_once(gowa, agent):
    p = say('fix the build', chat=GROUP)
    assert not agent.started
    edit = {**payload('/leafy fix the build', chat=GROUP), 'original_message_id': p['id']}
    hear(edit, 'message.edited')
    hear(edit, 'message.edited')
    assert len(agent.started) == 1


def test_a_retried_webhook_is_one_call(gowa, agent):
    p = say('/leafy once', chat=GROUP)
    hear(p)
    assert len(agent.started) == 1


# --- where it may write ----------------------------------------------------------------------------------------------


def test_send_to_uncalled_chat_is_refused(gowa, agent):
    say('/leafy hello', chat=GROUP)
    gowa.calls.clear()
    assert chat.post(FRIEND, None, 'hi there') is None
    assert 'writes only in a chat you called it from' in chat.last_error()
    assert not gowa.calls  # nothing reached GOWA
    with pytest.raises(chat.RefusedError, match='called it from'):
        chat.must(chat.post('999@g.us', None, 'x'), 'the note')
    assert chat.post(GROUP, None, 'still fine') is not None


def test_call_window_expires(gowa, agent, monkeypatch):
    say('/leafy hello', chat=GROUP)
    assert chat.post(GROUP, None, 'within the day')
    monkeypatch.setitem(wa._meta['calls'], GROUP, time.time() - wa.CALL_WINDOW - 1)
    gowa.calls.clear()
    assert chat.post(GROUP, None, 'a day later') is None and not gowa.calls
    say('/leafy again', chat=GROUP)
    assert chat.post(GROUP, None, 'reopened') is not None


def test_never_starts_a_chat(gowa, agent):
    with pytest.raises(RuntimeError, match='never starts a chat'):
        chat.open_dm(FRIEND)
    uid, why = chat.find_user('Salah')
    assert uid is None and 'never writes to anyone else' in why
    assert chat.channels() == [] and chat.colleagues() == []
    say('/leafy tell Salah the build is green', chat=GROUP)
    _, task = only_task()
    agent_sends(task, {'type': 'message', 'to': 'Salah', 'text': 'The build is green.'})
    item = ledger.items(task)[-1]
    assert item['state'] in ('refused', 'failed') and 'never writes to anyone else' in item['note']
    assert not [b for _p, b in gowa.sends() if b['phone'] not in (GROUP, OWNER)]


def test_echo_is_dropped_even_before_send_returns(gowa, agent):
    say('/leafy hello', chat=GROUP)
    started, echoes = len(agent.started), []

    def echo(mid):  # GOWA's webhook delivers the sent message while /send/message is still under way, unsigned
        t = threading.Thread(target=hear, args=(payload('/leafy hello', chat=GROUP, id=mid),))
        t.start()
        echoes.append(t)

    gowa.during_send = echo
    chat.post(GROUP, None, 'hello')
    echoes[0].join(5)
    assert not echoes[0].is_alive() and len(agent.started) == started


def test_its_sent_id_is_never_a_call(gowa, agent):
    say('/leafy hello', chat=GROUP)
    ts = chat.post(GROUP, None, 'hi')
    wid = wa._wa_id(GROUP, ts)
    hear(payload('/leafy hello', chat=GROUP, id=wid))  # the echo, arriving later, unsigned somehow
    assert len(agent.started) == 1


def test_edit_delete_react_only_own_messages(gowa, agent):
    p = say('/leafy hello', chat=GROUP)
    call_ts = wa._ts[(GROUP, p['id'])]
    gowa.calls.clear()
    assert not chat.update(GROUP, call_ts, 'changed') and 'only its own messages' in chat.last_error()
    assert not chat.delete(GROUP, call_ts)
    assert not gowa.calls
    mine = chat.post(GROUP, None, 'a reply')
    assert chat.delete(GROUP, mine)
    assert gowa.sends()[-1][0].endswith('/revoke')


def test_quiet_in_other_chats(gowa, agent):
    say('/leafy hello', chat=GROUP)
    gowa.calls.clear()
    ts = chat.post(GROUP, None, 'answer')
    assert chat.note_only(GROUP, None, ':seedling: thinking…') is None
    chat.react(GROUP, ts, 'eyes')
    assert not chat.update(GROUP, ts, 'edited') and 'self chat' in chat.last_error()
    assert [p for p, _b in gowa.sends()] == ['/send/message']
    gowa.calls.clear()
    own = chat.post(OWNER, None, 'answer')
    assert chat.note_only(OWNER, None, ':seedling: thinking…')
    chat.react(OWNER, own, 'eyes')
    assert chat.update(OWNER, own, 'edited')
    assert [p.split('/')[-1] for p, _b in gowa.sends()] == ['message', 'message', 'reaction', 'update']


def test_buttons_become_one_line_in_the_self_chat_and_nothing_elsewhere(gowa, agent):
    say('/leafy hello', chat=GROUP)
    chat.post(OWNER, None, 'Post this?', md='Post this?', buttons=[('post_yes', 'Post', 'k', 'primary')])
    chat.post(GROUP, None, 'Post this?', md='Post this?', buttons=[('post_yes', 'Post', 'k', 'primary')])
    to_owner, to_group = messages(gowa, OWNER)[-1], messages(gowa, GROUP)[-1]
    assert wa.HUB_LINE in to_owner['message'] and wa.HUB_LINE not in to_group['message']


def test_a_bridge_restarted_with_it_is_reconnecting_not_unlinked_and_sends_wait_for_it(gowa, agent):
    # the companion and its bridge restart together: the bridge restores the session a few seconds later
    wa._status.update(ok_at=0.0, up_since=0.0, logged_in=False, connected=False)
    gowa.logged_in = False
    wa.connect()
    assert not wa.check_setup()  # no "not linked" on the hub's activity
    assert not wa.connected() and wa.connection_error() == 'reconnecting to WhatsApp'
    gowa.login_after = 2
    gowa.calls.clear()
    assert chat.post(OWNER, None, 'hi')  # waited for the session, then sent
    assert messages(gowa, OWNER) and wa.connected() and wa.paired()
    # still not logged in once the bridge had its time: that is a lost link
    gowa.login_after, gowa.logged_in = None, False
    wa._refresh()
    wa._status['up_since'] -= wa.RECONNECT + 1
    assert any('not linked' in p for p, _ in wa.check_setup())
    assert chat.post(OWNER, None, 'hi') is None and 'not linked' in chat.last_error()


def test_banned_or_logged_out_pauses_sends(gowa, agent):
    until = '2099-01-01T00:00:00Z'
    hear({'code': 101, 'reason': 'sent too many messages', 'expires_at': until}, 'device.temporary_ban')
    assert chat.post(OWNER, None, 'hi') is None and 'paused this number' in chat.last_error()
    assert not wa.connected() and 'sent too many messages' in wa.connection_error()
    assert any('paused this number' in p for p, _ in wa.check_setup())
    wa._meta['hold'] = {}
    hear({'code': 401, 'reason': 'logged out from another device', 'on_connect': False}, 'device.logged_out')
    assert chat.post(OWNER, None, 'hi') is None and 'not linked' in chat.last_error()
    assert wa.connected() and not wa.paired() and wa.pairing_detail() == 'logged out'
    hear({'code': 403, 'reason': 'locked'}, 'device.logged_out')
    assert not wa.connected() and 'locked' in wa.connection_error()
    assert not gowa.sends()


def test_long_answers_are_at_most_three_messages_and_the_rest_a_file(gowa, agent):
    ts = chat.post(OWNER, None, 'x', md='\n'.join(f'line {i} ' + 'word ' * 40 for i in range(200)))
    assert ts
    sends = gowa.sends(OWNER)
    assert [p for p, _ in sends] == ['/send/message', '/send/file']
    assert sends[1][1]['file'].startswith('file:answer-')


def test_sends_are_paced(gowa, agent, monkeypatch):
    waited = []
    monkeypatch.setattr(wa, '_sleep', waited.append)
    chat.post(OWNER, None, 'one')
    chat.post(OWNER, None, 'two')
    assert waited and 0 < waited[0] <= wa.PER_CHAT_GAP


def test_only_listed_endpoints(gowa):
    with pytest.raises(wa.WhatsAppError, match='not a route'):
        wa._call('POST', '/send/poll', body={'phone': OWNER})
    with pytest.raises(wa.WhatsAppError, match='not a route'):
        wa._call('POST', '/message/{id}/read', id='x')
    src = pathlib.Path(wa.__file__).read_text()
    tree = ast.parse(src)
    routes = [
        n.value for n in ast.walk(tree) if isinstance(n, ast.Constant) and re.fullmatch(r'/send/\w+', str(n.value))
    ]
    listed = {r for _m, r in wa.ENDPOINTS}
    assert set(routes) <= listed  # every send route it names is one of ENDPOINTS
    assert not any(r in src for r in ('/send/poll', '/send/presence', '/send/chat-presence', '/read'))


# --- the webhook ----------------------------------------------------------------------------------------------------


@pytest.fixture
def webhook():
    server = ThreadingHTTPServer(('127.0.0.1', 0), wa._Webhook)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f'http://127.0.0.1:{server.server_address[1]}/whatsapp'
    server.shutdown()


def post_raw(url, body, sig):
    req = urllib.request.Request(url, data=body, headers={'X-Hub-Signature-256': sig}, method='POST')
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code


def test_signature_required(gowa, agent, webhook):
    body = json.dumps(event('message', payload('/leafy hi'))).encode()
    assert post_raw(webhook, body, '') == 401
    assert post_raw(webhook, body, signature(body, 'wrong')) == 401
    assert not agent.started and wa._bad_signatures[0] == 2
    assert any('wrong signature' in p for p, _ in wa.check_setup())
    assert post_raw(webhook, body, signature(body)) == 200
    end = time.time() + 5
    while not agent.started and time.time() < end:  # answered first, then handled
        time.sleep(0.02)
    assert len(agent.started) == 1


# --- the account and the hub's link card ----------------------------------------------------------------------------


def test_the_linked_account_is_the_owner(gowa):
    assert config.owner_in('whatsapp') == OWNER and config.is_owner(OWNER)
    assert chat.dm_owner(app='whatsapp') == OWNER and chat.is_dm(OWNER) and not chat.is_dm(FRIEND)
    assert chat.app_of(OWNER) == chat.app_of(GROUP) == chat.app_of(OWNER_LID) == 'whatsapp'
    assert wa.workspace() == 'https://wa.me/491700000001'


def test_a_relink_with_another_number_forgets_the_calls(gowa, agent, monkeypatch):
    say('/leafy hi', chat=GROUP)
    monkeypatch.setattr(wa, '_bare', lambda jid: '491799999999@s.whatsapp.net' if jid else '')
    wa._refresh()
    assert wa._meta['calls'] == {} and config.owner_in('whatsapp') == '491799999999@s.whatsapp.net'


def test_the_self_chat_by_its_hidden_id_is_the_self_chat(gowa, agent, monkeypatch):
    say('/leafy note to self', chat_lid=OWNER_LID)
    assert wa._meta['owner_lid'] == OWNER_LID
    say('/leafy one more', chat=OWNER_LID)
    assert {t['channel'] for t in state.state['tasks'].values()} == {OWNER}


def test_link_by_qr_writes_the_card_until_linked(gowa, monkeypatch):
    gowa.logged_in = False
    wa._refresh()
    assert not wa.paired() and wa.pairing_detail() == 'not linked'
    checks = iter([False, False, True])

    def status_then_linked():
        gowa.logged_in = next(checks)
        real_refresh()

    real_refresh = wa._refresh
    monkeypatch.setattr(wa, '_refresh', status_then_linked)
    wa.link_device('')
    qr = [link for link in gowa.store.links if link and link['state'] == 'qr']
    assert qr and qr[0]['qr'].startswith('data:image/png;base64,')
    assert gowa.store.links[-1] is None and wa.paired()  # linked: the card's file goes
    assert gowa.of('/statics/qrcode/scan-qr-1.png')


def test_link_with_a_code_shows_the_code(gowa, monkeypatch):
    gowa.logged_in = False
    wa._refresh()
    monkeypatch.setattr(wa, 'LINK_FOR', 0.01)
    wa.link_device('+49 170 0000001')
    [asked] = gowa.of('/app/login-with-code')
    assert asked == {'phone': '491700000001'}
    assert gowa.store.links[0] == {'state': 'code', 'code': 'ABCD-EFGH', 'expires': gowa.store.links[0]['expires']}
    assert gowa.store.links[-1] is None  # given up after LINK_FOR


def test_a_failed_link_says_why_on_the_card(gowa):
    gowa.logged_in = False
    gowa.fail['/app/login'] = [(500, 'websocket not connected')]
    wa.link_device('')
    assert gowa.store.links[-1] == {'state': 'failed', 'error': 'websocket not connected'}


def test_the_channel_states_follow_the_link(gowa):
    def state_now():
        publish._channel_rows.clear()
        return publish._channels(time.time())[0]

    assert (state_now()['state'], state_now()['detail']) == ('live', '')
    gowa.logged_in = False
    wa._refresh()  # the bridge just started: it may still restore the session
    assert (state_now()['state'], state_now()['detail']) == ('connecting', 'reconnecting to WhatsApp')
    wa._status['up_since'] -= wa.RECONNECT + 1
    assert (state_now()['state'], state_now()['detail']) == ('pairing', 'not linked')


def test_replay_hands_on_only_what_came_after_the_last_message_it_heard(gowa, agent):
    stale = {'id': 'OLD', 'timestamp': '2026-12-02T05:00:00Z', 'is_from_me': True, 'content': 'an old note'}
    missed = {'id': 'NEW', 'timestamp': '2099-12-02T05:00:00Z', 'is_from_me': True, 'content': '/leafy do this'}
    note = {'id': 'NOTE', 'timestamp': '2099-12-02T05:00:01Z', 'is_from_me': True, 'content': 'just a note'}
    gowa.history[OWNER] = [stale, missed, note]
    wa.replay(OWNER)
    assert not agent.started  # never heard a message: nothing can have been missed
    say('/leafy first', timestamp='2026-12-02T05:01:00Z')
    wa.replay(OWNER)
    assert [t for _p, t, _m in agent.started] == ['first', 'do this']


def test_a_notice_reaches_the_owner_in_their_self_chat(gowa):
    notices.test('whatsapp')
    [m] = messages(gowa)
    assert m['phone'] == OWNER and 'A test from the hub' in m['message']


@pytest.mark.parametrize('where', [FRIEND, GROUP], ids=['their 1:1 chat', 'a group'])
def test_the_owners_quick_call_elsewhere_gets_eyes_at_once_then_only_the_answer(gowa, agent, monkeypatch, where):
    p = say('/leafy what is up', chat=where)
    assert in_their_chat(gowa, where) == [('react', '👀')]
    assert gowa.sends(where)[0][0] == f'/message/{p["id"]}/reaction'
    _, task = only_task()
    finish(task, monkeypatch, 'Not much.')
    for fn, arg in gowa.due:  # its STATUS_DELAY passes after the answer: no status message
        fn(arg)
    seen = in_their_chat(gowa, where)
    assert [k for k, _w in seen] == ['react', 'send'] and seen[1][1].startswith('Not much.')


@pytest.mark.parametrize('where', [FRIEND, GROUP], ids=['their 1:1 chat', 'a group'])
def test_the_owners_slow_call_elsewhere_gets_one_status_in_neutral_words(gowa, agent, monkeypatch, where):
    say('/leafy sort my invoices', chat=where)
    _, task = only_task()
    for fn, arg in gowa.due:  # STATUS_DELAY passes without an answer
        fn(arg)
    [status] = [e for e in wa._logs[where] if e.get('status')]
    running = {'running': True, 'last_status': 'running', 'last_done': '', 'requests': [], 'prs': [], 'workers': []}
    for minutes in (2, 5):
        status['at'] = status['shown'] = time.time() - minutes * 60
        task.update(last_status='', last_status_at=0)
        snap = {**running, 'messages': [('m1', t3db.stamp(), 'Reading invoices.pdf')]}
        monkeypatch.setattr(t3, 'snapshot', lambda tid, since, snap=snap: snap)
        tasks.tick(task)
    finish(task, monkeypatch, 'Sorted.')
    seen = in_their_chat(gowa, where)
    assert seen[:-1] == [
        ('react', '👀'),
        ('send', 'Thinking…'),
        ('edit', 'Working on it…'),
        ('edit', 'Still working… (5 min)'),
    ]
    assert all(STATUS.fullmatch(w) for _k, w in seen[1:-1])
    assert seen[-1][0] == 'edit' and seen[-1][1].startswith('Sorted.')  # the status message became the answer
    assert not any('invoices.pdf' in str(b) for _p, b in gowa.sends(where))


def test_an_answer_too_long_for_the_status_goes_out_first_and_only_then_the_status_says_done(gowa, agent, monkeypatch):
    say('/leafy explain the invoices', chat=FRIEND)
    _, task = only_task()
    for fn, arg in gowa.due:  # STATUS_DELAY passes without an answer
        fn(arg)
    finish(task, monkeypatch, 'word ' * 900)  # over one message (fmt.LIMIT)
    seen = in_their_chat(gowa, FRIEND)
    assert seen[:2] == [('react', '👀'), ('send', 'Thinking…')] and seen[-1] == ('edit', 'Done.')
    assert {k for k, _w in seen[2:-1]} == {'send'} and seen[2][1].startswith('word word')


def test_a_turn_the_owner_took_over_in_t3_sends_nothing_and_the_next_call_is_answered(gowa, agent, monkeypatch):
    say('/leafy check the queue', chat=GROUP)
    _, task = only_task()
    running = {'running': True, 'last_status': '', 'last_done': '', 'messages': [], 'requests': [], 'prs': []}
    running |= {'workers': [], 'typed': 'Why the PR title change'}
    monkeypatch.setattr(t3, 'snapshot', lambda tid, since: running)
    tasks.tick(task)  # the owner wrote to the chat in T3 itself: the turn is theirs now
    done = {**running, 'running': False, 'last_status': 'completed', 'last_done': t3db.stamp()}
    done['messages'] = [('m1', t3db.stamp(), "I didn't rename #6832.")]
    monkeypatch.setattr(t3, 'snapshot', lambda tid, since: done)
    tasks.tick(task)
    for fn, arg in gowa.due:  # its STATUS_DELAY passes: no status either
        fn(arg)
    assert in_their_chat(gowa, GROUP) == [('react', '👀')] and not messages(gowa)
    tasks.follow_up(task, 'deploy it to prod', None, task['trigger_ts'], 'thread')  # called again from the group
    finish(task, monkeypatch, 'Deployed.')
    [answer] = messages(gowa, GROUP)
    assert answer['message'].startswith(SIGNED) and 'Deployed.' in answer['message']
    assert 'rename' not in str(gowa.sends())
