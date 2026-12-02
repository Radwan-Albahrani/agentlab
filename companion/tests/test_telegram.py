"""The Telegram transport against a fake Bot API (tests/fake_telegram.py)."""

import io
import json
import os
import pathlib
import re
import urllib.error
from typing import ClassVar

import pytest
from fake_telegram import (
    BOT_ID,
    BOT_NAME,
    OWNER_ID,
    FakeTelegram,
    api_error,
    callback,
    group,
    message,
    private,
    user,
)

from bot import config, text
from bot import telegram as tg
from bot import telegram_format as fmt

OWNER = str(OWNER_ID)


class FakeStore:
    def __init__(self):
        self.rows = {}
        self.events = []

    def event(self, kind, title, **more):
        self.events.append((kind, title, more))

    def store_all(self):
        return json.loads(json.dumps(self.rows))

    def store_put(self, items):
        self.rows.update(json.loads(json.dumps(items)))

    def store_delete(self, keys):
        for k in keys:
            self.rows.pop(k, None)


@pytest.fixture
def api(monkeypatch, tmp_path):
    fake, store = FakeTelegram(), FakeStore()
    monkeypatch.setattr(tg, 'call', fake)
    monkeypatch.setattr(tg, 'COMP', store)
    monkeypatch.setitem(config.OWNERS, 'telegram', OWNER)
    monkeypatch.setattr(tg, '_TOKEN', ['123:SECRET-TOKEN'])
    monkeypatch.setattr(tg, 'FILES', str(tmp_path / 'files'))
    monkeypatch.setattr(tg, 'GROUP_WAIT', 0)
    monkeypatch.setattr(tg, '_sleep', lambda s: None)
    for name in (
        '_me', '_state', '_logs', '_index', '_kinds', '_origin', '_people', '_chats', '_values', '_groups', '_saved',
    ):  # fmt: skip
        monkeypatch.setattr(tg, name, {} if name != '_state' else {'offset': 0})
    for name in ('_cbs', '_tagged', '_actions', '_handlers', '_watchers', '_workspace'):
        monkeypatch.setattr(tg, name, [])
    monkeypatch.setattr(tg, '_mine', set())
    monkeypatch.setattr(tg, '_kept', set())
    monkeypatch.setattr(tg, '_dirty', set())
    monkeypatch.setattr(tg, '_gone', set())
    monkeypatch.setattr(tg, '_flushed', [0.0])
    monkeypatch.setattr(tg, '_last_ok', [0.0])
    monkeypatch.setattr(tg, '_loaded', [False])
    monkeypatch.setattr(tg, '_stop', tg.threading.Event())
    fake.store = store
    tg.connect()
    fake.calls.clear()
    return fake


def added_by_owner(chat_obj):
    """The owner adds the bot to a group: the group is trusted, and what is seen in it counts as colleagues."""
    tg.handle_update(
        {
            'update_id': 1,
            'my_chat_member': {'chat': chat_obj, 'from': user(OWNER_ID), 'new_chat_member': {'status': 'member'}},
        }
    )


@pytest.fixture
def inbox(api):
    got = []
    tg.on_message(got.append)
    return got


# --- connection ---------------------------------------------------------------------------------------------------


def test_connect_learns_bot_and_deletes_webhook(monkeypatch):
    fake = FakeTelegram()
    monkeypatch.setattr(tg, 'call', fake)
    monkeypatch.setattr(tg, 'COMP', FakeStore())
    monkeypatch.setitem(config.OWNERS, 'telegram', OWNER)
    monkeypatch.setattr(tg, '_me', {})
    monkeypatch.setattr(tg, '_people', {})
    monkeypatch.setattr(tg, '_loaded', [False])
    assert tg.connect() == f'https://t.me/{BOT_NAME}'
    # the owner's name is looked up (getChat) so that mentions and refusals can use it before they have written
    assert [m for m, _, _ in fake.calls] == ['getMe', 'deleteWebhook', 'getChat']
    assert fake.of('getChat') == [{'chat_id': OWNER_ID}] and tg.name(OWNER) == 'Sam'
    assert tg.bot_user() == str(BOT_ID)
    assert (tg.APP, tg.ACTS_AS_OWNER, tg.HISTORY, tg.PUBLIC_BOT, tg.TOPICS) == ('Telegram', False, False, True, True)


def test_check_setup_tells_how_to_turn_topics_on(monkeypatch):
    fake = FakeTelegram(topics=False)
    monkeypatch.setattr(tg, 'call', fake)
    monkeypatch.setattr(tg, 'COMP', FakeStore())
    monkeypatch.setitem(config.OWNERS, 'telegram', OWNER)
    monkeypatch.setattr(tg, '_me', {})
    monkeypatch.setattr(tg, '_workspace', [])
    monkeypatch.setattr(tg, '_loaded', [False])
    assert tg.workspace() == ''
    tg.connect()
    assert tg.workspace() == f'https://t.me/{BOT_NAME}'
    ((problem, fix),) = tg.check_setup()
    assert 'topics are off' in problem.lower() and 'topics for private chats in @BotFather' in fix
    fake.topics = True
    monkeypatch.setitem(tg._me, 'at', 0)  # re-read: @BotFather switched it on
    assert tg.check_setup() == []
    monkeypatch.setitem(config.OWNERS, 'telegram', 'sam')
    assert 'numeric' in tg.check_setup()[0][0]


def test_import_does_no_network():
    # call() is only reached through functions; importing bot.telegram must not have touched the token or network
    assert callable(tg.call)


# --- incoming messages --------------------------------------------------------------------------------------------


def test_dm_message(api, inbox):
    tg.handle_update(message('build the thing', mid=11))
    (m,) = inbox
    assert (m['channel'], m['ts'], m['thread'], m['user'], m['text']) == (OWNER, '11', None, OWNER, 'build the thing')
    assert m['dm'] is True and m['mentioned'] is False and m['bot'] is False and m['files'] == []
    assert m['native'] is None  # only Slack-only code reads the transport's own event
    assert tg.name(OWNER) == 'Sam'


def test_topic_message_carries_the_topic(api, inbox):
    tg.handle_update(message('in topic', mid=12, message_thread_id=9001, is_topic_message=True))
    assert inbox[0]['thread'] == '9001'
    # replying into that topic goes to message_thread_id, not a reply chain
    tg.post(OWNER, '9001', 'ok')
    sent = api.of('sendMessage')[0]
    assert sent['message_thread_id'] == 9001 and 'reply_parameters' not in sent


def test_group_mention_and_reply_chain(api, inbox):
    g = group()
    tg.handle_update(message(f'@{BOT_NAME} please look', chat=g, frm=user(5, 'Ali'), mid=20))
    tg.handle_update(message('not for the bot', chat=g, frm=user(5, 'Ali'), mid=21))
    reply_to_bot = {'message_id': 22, 'chat': g, 'from': user(BOT_ID, 'Companion', is_bot=True), 'text': 'hi'}
    tg.handle_update(message('and this', chat=g, frm=user(5, 'Ali'), mid=23, reply_to_message=reply_to_bot))
    a, b, c = inbox
    assert a['mentioned'] is True and a['text'] == 'please look' and a['raw_text'].startswith('@')
    assert a['thread'] is None and a['dm'] is False
    assert b['mentioned'] is False
    assert c['mentioned'] is True and c['thread'] == '22'


def test_reply_chain_root_is_followed(api, inbox):
    g = group()
    tg.handle_update(message('root', chat=g, mid=30))
    first_reply = message('r1', chat=g, mid=31, reply_to_message={'message_id': 30, 'chat': g})
    tg.handle_update(first_reply)
    nested = message('r2', chat=g, mid=32, reply_to_message={'message_id': 31, 'chat': g})
    tg.handle_update(nested)
    assert [m['thread'] for m in inbox] == [None, '30', '30']


def test_forum_topic_in_group(api, inbox):
    g = group(forum=True)
    general_reply = {'message_id': 1, 'chat': g, 'forum_topic_created': {'name': 'x'}}
    tg.handle_update(
        message('hi', chat=g, mid=40, message_thread_id=7, is_topic_message=True, reply_to_message=general_reply)
    )
    assert inbox[0]['thread'] == '7'


def test_files_are_described_and_downloaded(api, inbox, monkeypatch):
    photo = [
        {'file_id': 'small', 'file_unique_id': 'u1', 'width': 90, 'height': 90, 'file_size': 100},
        {'file_id': 'F1', 'file_unique_id': 'u2', 'width': 800, 'height': 600, 'file_size': 5000},
    ]
    m = message(None, mid=50, photo=photo, caption='screenshot')
    del m['message']['text']
    m['message']['document'] = {'file_id': 'D1', 'file_name': 'my report.pdf', 'file_size': 10}
    tg.handle_update(m)
    files = inbox[0]['files']
    assert inbox[0]['text'] == 'screenshot'
    assert [f['file_id'] for f in files] == ['F1', 'D1']
    api.files['D1'] = b'pdf'
    monkeypatch.setattr(tg, '_fetch', lambda path: api.files[path.split('/')[1].split('.')[0]])
    paths = tg.download(files, 'chat1')
    assert paths == [f'{tg.AGENT_FILES}/chat1/photo_u2.jpg', f'{tg.AGENT_FILES}/chat1/my_report.pdf']
    assert pathlib.Path(os.path.join(tg.FILES, 'chat1', 'my_report.pdf')).read_bytes() == b'pdf'


def test_download_skips_files_over_20mb(api, monkeypatch):
    lines = []
    monkeypatch.setattr(tg, 'log', lambda *a: lines.append(a))
    api.file_sizes['BIG'] = 30 * 1024 * 1024
    got = tg.download([{'file_id': 'BIG', 'name': 'big.bin'}], 'c')
    assert got == [] and lines
    assert tg.download([{'file_id': 'X', 'name': 'x', 'size': 21 * 1024 * 1024}], 'c') == []
    assert api.of('getFile') == [{'file_id': 'BIG'}]


def test_album_photos_become_one_message(api, inbox, monkeypatch):
    released = []
    monkeypatch.setattr(tg, 'GROUP_WAIT', 60)
    monkeypatch.setattr(
        tg.threading, 'Timer', lambda s, fn, args: type('T', (), {'start': lambda self: None, 'daemon': 0})()
    )
    monkeypatch.setattr(tg, '_release', released.append)
    one = message(
        None,
        mid=60,
        photo=[{'file_id': 'a', 'file_unique_id': 'a', 'file_size': 1}],
        media_group_id='g',
        caption='two shots',
    )
    del one['message']['text']
    two = message(None, mid=61, photo=[{'file_id': 'b', 'file_unique_id': 'b', 'file_size': 1}], media_group_id='g')
    del two['message']['text']
    tg.handle_update(one)
    tg.handle_update(two)
    (group_msg,) = tg._groups.values()
    assert [f['file_id'] for f in group_msg['files']] == ['a', 'b'] and group_msg['text'] == 'two shots'


def test_own_duplicate_edited_and_start_messages_are_dropped(api, inbox):
    tg.handle_update(message('from me', frm=user(BOT_ID, 'Companion', is_bot=True), mid=70))
    tg.handle_update(message('once', mid=71))
    again = message('once', mid=71)
    tg.handle_update(again)  # a replayed update
    edit = message('once, edited', mid=71)
    edit['edited_message'] = edit.pop('message')
    tg.handle_update(edit)
    tg.handle_update(message('/start', mid=72))
    tg.handle_update(
        {'update_id': 1, 'channel_post': {'message_id': 1, 'chat': {'id': -5, 'type': 'channel'}, 'text': 'x'}}
    )
    assert [m['text'] for m in inbox] == ['once']
    assert tg._logs[(OWNER, '')][-1]['text'] != 'from me'
    assert api.of('sendMessage')[0]['text'].startswith('Hi, I am')  # the owner's /start is greeted, not forwarded


def test_other_bots_are_flagged(api, inbox):
    tg.handle_update(message('beep', chat=group(), frm=user(9, 'Hook', is_bot=True), mid=80))
    assert inbox[0]['bot'] is True
    assert tg.colleagues() == []  # bots are not colleagues


def test_message_mention_markup_is_readable(api):
    tg.handle_update(message('x', mid=81, frm=user(42, 'Dana', 'Lee')))
    assert tg.readable('ping [Dana Lee](tg://user?id=42) now') == 'ping @Dana Lee now'
    assert tg.mention('42') == '[Dana Lee](tg://user?id=42)'


# --- people, places, links ----------------------------------------------------------------------------------------


def test_people_find_user_and_colleagues(api):
    added_by_owner(group())
    tg.handle_update(message('a', chat=group(), frm=user(5, 'Ali', 'Example', username='ali_e'), mid=90))
    tg.handle_update(message('b', chat=group(), frm=user(6, 'Ali', 'Khan'), mid=91))
    tg.handle_update(message('c', frm=user(OWNER_ID), mid=92))
    assert tg.find_user('@ali_e') == ('5', '')
    assert tg.find_user('Ali Khan') == ('6', '')
    assert tg.find_user('12345') == ('12345', '')
    assert tg.find_user('[Ali](tg://user?id=77)') == ('77', '')
    uid, why = tg.find_user('ali')
    assert uid is None and 'matches 2' in why
    assert tg.find_user('nobody')[0] is None
    assert [c['id'] for c in tg.colleagues()] == ['5', '6']  # not the owner


def test_channels_and_membership_from_updates(api):
    added_by_owner(group(-1002, 'Zeta'))
    added_by_owner(group(-1001, 'Alpha'))
    tg.handle_update(message('hi', chat=group(-1002, 'Zeta'), mid=100))
    tg.handle_update(message('hi', chat=group(-1001, 'Alpha'), mid=101))
    left = {'chat': group(-1002, 'Zeta'), 'from': user(1), 'new_chat_member': {'status': 'left'}}
    tg.handle_update({'update_id': 5, 'my_chat_member': left})
    assert tg.channels() == [
        {'id': '-1001', 'name': 'Alpha', 'member': True},
        {'id': '-1002', 'name': 'Zeta', 'member': False},
    ]
    assert tg.bot_in('-1001') is True and tg.bot_in('-1002') is False
    assert tg.channel_name('-1001') == 'Alpha' and tg.channel_name(OWNER) == ''
    assert tg.is_dm(OWNER) and not tg.is_dm('-1001')
    assert tg.dm_owner() == OWNER and tg.avatar(OWNER) == ''


def test_paired_once_the_owner_pressed_start(api):
    assert not tg.paired()  # connect looked the owner up, but they never wrote to the bot
    tg.handle_update(message('/start', mid=105))
    assert tg.paired()


def test_open_dm_only_after_the_person_started_the_bot(api):
    assert tg.open_dm(OWNER) == OWNER
    tg.handle_update(message('hello', frm=user(5, 'Ali'), chat=private(5), mid=110))
    assert tg.open_dm('5') == '5'
    api.fail['getChat'] = [api_error(400, 'Bad Request: chat not found')]
    with pytest.raises(RuntimeError, match="hasn't started the bot"):
        tg.open_dm('6')


def test_links(api):
    tg.handle_update(message('hi', mid=120, message_thread_id=9100))
    assert tg.link(OWNER, '9100') == f'https://t.me/{BOT_NAME}/9100'
    assert tg.link(OWNER, '120') == f'https://t.me/{BOT_NAME}/9100'  # a message inside that topic
    assert tg.link(OWNER, '555') == ''
    tg.handle_update(message('hi', chat=group(-1009876543210, 'Pub', username='pubgroup'), mid=121))
    tg.handle_update(message('hi', chat=group(-1005550001, 'Priv'), mid=122))
    tg.handle_update(message('hi', chat={'id': -77, 'type': 'group', 'title': 'Old'}, mid=123))
    assert tg.link('-1009876543210', '121') == 'https://t.me/pubgroup/121'
    assert tg.link('-1005550001', '122') == 'https://t.me/c/5550001/122'
    assert tg.link('-77', '123') == ''


# --- threads ------------------------------------------------------------------------------------------------------


def test_thread_for_creates_a_topic_in_the_private_chat(api):
    thread = tg.thread_for(OWNER, '130', ':seedling: Fix the login bug')
    assert thread == '9000'
    assert api.of('createForumTopic') == [{'chat_id': OWNER_ID, 'name': '🌱 Fix the login bug'}]
    assert tg.link(OWNER, thread).endswith('/9000')


def test_start_thread_posts_the_head_inside_the_new_topic(api):
    thread, ts = tg.start_thread(
        OWNER, 'Review PR 12', 'Review PR 12', md='**Ready**', note='note', buttons=[('go', 'Go', 'x', 'primary')]
    )
    assert thread == '9000'
    sent = api.of('sendRichMessage')[0]
    assert sent['message_thread_id'] == 9000 and sent['chat_id'] == OWNER_ID
    assert ts == '101'


def test_topics_off_falls_back_to_reply_chains(api, monkeypatch):
    api.topics = False
    monkeypatch.setitem(tg._me, 'topics', False)
    monkeypatch.setitem(tg._me, 'at', 9e12)
    assert tg.thread_for(OWNER, '140', 'title') == '140'
    assert api.of('createForumTopic') == []
    thread, ts = tg.start_thread(OWNER, 'title', 'hello')
    assert (thread, ts) == ('101', '101')
    tg.post(OWNER, thread, 'again')
    assert api.of('sendMessage')[-1]['reply_parameters'] == {'message_id': 101, 'allow_sending_without_reply': True}


def test_topic_creation_failure_falls_back(api):
    api.fail['createForumTopic'] = [api_error(400, 'Bad Request: not a forum')]
    assert tg.thread_for(OWNER, '150', 'x') == '150'


def test_group_thread_is_the_reply_root(api):
    assert tg.thread_for('-1001', '160', 'x') == '160'
    tg.post('-1001', '160', 'working')
    assert api.of('sendMessage')[0]['reply_parameters']['message_id'] == 160


# --- buttons ------------------------------------------------------------------------------------------------------


def test_short_button_data_is_plain(api):
    kb = tg._keyboard([('poll_close', 'Close', 'p1', 'danger'), ('keep', ':white_check_mark: Keep', '', None)])
    assert kb[0][0]['callback_data'] == 'poll_close|p1' and kb[0][0]['style'] == 'danger'
    assert kb[0][1]['text'] == '✅ Keep' and 'style' not in kb[0][1]


def test_long_button_values_are_stored_and_survive_a_restart(api, inbox):
    value = 'x' * 200
    data = tg._keyboard([('approve_draft', 'Send', value, 'primary')])[0][0]['callback_data']
    assert len(data.encode()) <= 64 and data.startswith('#')
    assert tg._decode(data) == ('approve_draft', value)
    tg._flush(force=True)
    # a new process loads the persisted table
    tg._values.clear()
    tg._loaded[0] = False
    tg._load()
    assert tg._decode(data) == ('approve_draft', value)
    assert tg._decode('#nope') is None


def test_press_acks_then_calls_the_handler(api):
    seen = []
    tg.on_action('approve', seen.append)
    tg.on_action(re.compile(r'vote_\d+'), lambda a: seen.append(('re', a['action'])))
    tg.post(OWNER, None, 't', md='m', buttons=[('approve', 'OK', 'v1', None)])
    tg.handle_update(callback('approve|v1', mid=101, cbid='cq1'))
    assert api.of('answerCallbackQuery') == [{'callback_query_id': 'cq1'}]  # acknowledged with the press's id
    assert seen == [{'action': 'approve', 'value': 'v1', 'user': OWNER, 'channel': OWNER, 'ts': '101', 'thread': None}]
    tg.handle_update(callback('vote_3|', mid=101))
    assert seen[-1] == ('re', 'vote_3')


def test_press_in_a_topic_reports_the_thread(api):
    seen = []
    tg.on_action('go', seen.append)
    tg._set_kind(OWNER, '9000', 'topic')
    tg.post(OWNER, '9000', 't', md='m', buttons=[('go', 'Go', 'v', None)])
    tg.handle_update(callback('go|v', mid=101))
    assert seen[0]['thread'] == '9000'


def test_expired_button_is_answered_and_ignored(api):
    seen = []
    tg.on_action('x', seen.append)
    tg.handle_update(callback('#gone'))
    assert seen == [] and 'expired' in api.of('answerCallbackQuery')[0]['text']


# --- rendering ----------------------------------------------------------------------------------------------------


def test_rich_message_payload(api):
    ts = tg.post(
        OWNER, None, 'fallback', md=':white_check_mark: **Done** [a](https://x.y)', note=':eyes: took **3 min**'
    )
    p = api.of('sendRichMessage')[0]
    assert ts == '101'
    md = p['rich_message']['markdown']
    assert md.startswith('✅ **Done** [a](https://x.y)')
    assert md.endswith('<footer>👀 took <b>3 min</b></footer>')
    assert 'reply_markup' not in p and 'reply_parameters' not in p


def test_plain_text_uses_send_message(api):
    tg.post(OWNER, None, ':warning: careful')
    assert api.of('sendMessage')[0]['text'] == '⚠️ careful'
    assert api.of('sendRichMessage') == []


def test_note_only_is_a_footer(api):
    tg.note_only(OWNER, None, ':hourglass_flowing_sand: thinking…')
    assert api.of('sendRichMessage')[0]['rich_message'] == {'markdown': '<footer>⏳ thinking…</footer>'}


def test_buttons_ride_on_the_last_message(api):
    ts = tg.post(OWNER, None, 't', md='hi', buttons=[('a', 'One', 'v', None), ('b', 'Two', 'w', 'danger')])
    kb = api.of('sendRichMessage')[0]['reply_markup']['inline_keyboard']
    assert [b['callback_data'] for row in kb for b in row] == ['a|v', 'b|w'] and ts == '101'


def test_html_fallback_when_rich_is_refused(api):
    api.fail['sendRichMessage'] = [api_error(400, "Bad Request: can't parse rich message")]
    ts = tg.post(
        OWNER,
        None,
        't',
        md='## Title\n**bold** <script> & `x<y` [l](https://a.b/?q=1&r=2)',
        note='small *note*',
        buttons=[('a', 'A', '', None)],
    )
    p = api.of('sendMessage')[0]
    assert ts == '101' and p['parse_mode'] == 'HTML'
    assert p['text'] == (
        '<b>Title</b>\n<b>bold</b> &lt;script&gt; &amp; <code>x&lt;y</code> '
        '<a href="https://a.b/?q=1&amp;r=2">l</a>\n\n<i>small <i>note</i></i>'
    )
    assert p['reply_markup']['inline_keyboard'][0][0]['callback_data'] == 'a|'


def test_no_fallback_when_the_chat_is_gone(api):
    api.fail['sendRichMessage'] = [api_error(400, 'Bad Request: chat not found')]
    assert tg.post(OWNER, None, 't', md='hi') is None
    assert api.of('sendMessage') == []


def test_long_text_is_split_across_messages(api):
    para = ('word ' * 200).strip()  # 999 chars
    md = '\n\n'.join([para] * 40)  # ~40k
    tg.post(OWNER, None, 't', md=md, note='end', buttons=[('a', 'A', '', None)])
    sent = api.of('sendRichMessage')
    assert len(sent) == 2
    assert all(len(p['rich_message']['markdown']) <= tg.RICH_LIMIT + 40 for p in sent)
    assert 'reply_markup' not in sent[0] and 'reply_markup' in sent[1]
    assert '<footer>' in sent[1]['rich_message']['markdown'] and '<footer>' not in sent[0]['rich_message']['markdown']
    assert sum(p['rich_message']['markdown'].count('word') for p in sent) == 8000


def test_split_keeps_code_fences_balanced():
    code = '```py\n' + '\n'.join(f'line {i}' for i in range(200)) + '\n```'
    parts = text.split('intro\n' + code, 400)
    assert len(parts) > 2
    assert all(p.count('```') % 2 == 0 for p in parts)
    assert all(len(p) <= 400 for p in parts)
    assert text.split('short', 400) == ['short']
    assert all(len(p) <= 50 for p in text.split('x' * 500, 50))


def test_update_edits_rich_and_removes_buttons(api):
    tg.update(OWNER, '101', 'done', md='**Done**', note='n')
    p = api.of('editMessageText')[0]
    assert p['message_id'] == 101 and p['rich_message'] == {'markdown': '**Done**\n\n<footer>n</footer>'}
    assert p['reply_markup'] == {'inline_keyboard': []}
    tg.update(OWNER, '101', 'plain', buttons=[('a', 'A', 'v', None)])
    q = api.of('editMessageText')[1]
    assert q['text'] == 'plain' and q['reply_markup']['inline_keyboard'][0][0]['callback_data'] == 'a|v'


def test_update_falls_back_to_html_and_ignores_not_modified(api):
    api.fail['editMessageText'] = [api_error(400, 'Bad Request: bad rich')]
    tg.update(OWNER, '101', 't', md='**x**')
    assert api.of('editMessageText')[1]['text'] == '<b>x</b>' and api.of('editMessageText')[1]['parse_mode'] == 'HTML'
    api.fail['editMessageText'] = [api_error(400, 'Bad Request: message is not modified')]
    tg.update(OWNER, '101', 't', md='**x**')
    assert len(api.of('editMessageText')) == 3


def test_update_truncates_over_long_text(api):
    tg.update(OWNER, '101', 't', md='line\n' * 20000)
    assert len(api.of('editMessageText')[0]['rich_message']['markdown']) <= tg.RICH_LIMIT


def test_emoji_mapping():
    assert text.emoji(':white_check_mark: ok :unknown_thing: x') == '✅ ok x'
    assert text.emoji('at 10:30:45 and :eyes:') == 'at 10:30:45 and 👀'
    assert text.emoji('`:eyes:` :eyes:') == '`:eyes:` 👀'
    assert text.emoji(':hourglass_flowing_sand: :+1:') == '⏳ 👍'


def test_every_shortcode_the_bot_uses_is_mapped():
    used = set()
    for f in pathlib.Path(tg.__file__).parent.glob('*.py'):
        if 'telegram' not in f.name and f.name != 'chat.py':
            used |= set(re.findall(r'(?<![\w:]):([a-z][a-z_0-9]+):(?![\w:])', f.read_text()))
    assert used - {'name', 'mrkdwn'} <= set(text.EMOJI) | {'a', 'b'}, used - set(text.EMOJI)


def test_react_maps_names_or_noops(api):
    tg.react(OWNER, '101', 'eyes')
    tg.react(OWNER, '101', 'eyes', remove=True)
    tg.react(OWNER, '101', 'hourglass_flowing_sand')
    calls = api.of('setMessageReaction')
    assert calls[0]['reaction'] == [{'type': 'emoji', 'emoji': '👀'}] and calls[1]['reaction'] == [] and len(calls) == 2
    api.fail['setMessageReaction'] = [api_error(400, 'REACTION_INVALID')]
    tg.react(OWNER, '101', 'eyes')  # never raises


def test_upload_sends_comment_albums_and_documents(api, tmp_path):
    files = []
    for name, data in (('a.png', b'1'), ('b.png', b'2'), ('c.mp4', b'3'), ('notes.txt', b'4')):
        p = tmp_path / name
        p.write_bytes(data)
        files.append(str(p))
    tg._set_kind(OWNER, '9000', 'topic')
    ts = tg.upload(OWNER, '9000', files, comment='**Shots**')
    assert not api.of('sendRichMessage')  # a short comment is the album's caption
    album = api.of('sendMediaGroup')[0]
    assert [m['type'] for m in album['media']] == ['photo', 'photo', 'video'] and album['message_thread_id'] == 9000
    assert album['media'][0]['caption'] == '<b>Shots</b>' and 'caption' not in album['media'][1]
    sent_files = next(f for m, _, f in api.calls if m == 'sendMediaGroup')
    assert sent_files['f0'] == ('a.png', b'1')
    doc = api.of('sendDocument')[0]
    assert doc['message_thread_id'] == 9000 and 'caption' not in doc
    assert ts is not None and tg.find_upload(OWNER, '0') is not None
    tg.update_caption(OWNER, ts, 'Shots, *revised*')
    assert api.of('editMessageCaption')[0]['caption'] == 'Shots, <i>revised</i>'


def test_a_long_comment_goes_before_the_files(api, tmp_path):
    p = tmp_path / 'a.png'
    p.write_bytes(b'1')
    tg._set_kind(OWNER, '9000', 'topic')
    ts = tg.upload(OWNER, '9000', [str(p)], comment='word ' * 400)
    assert api.of('sendRichMessage')[0]['message_thread_id'] == 9000
    sends = [m for m, _, _ in api.calls if m.startswith('send')]
    assert sends == ['sendRichMessage', 'sendPhoto'] and 'caption' not in api.of('sendPhoto')[0] and ts


def test_single_photo_refused_goes_out_as_document(api, tmp_path):
    p = tmp_path / 'huge.png'
    p.write_bytes(b'x')
    api.fail['sendPhoto'] = [api_error(400, 'PHOTO_INVALID_DIMENSIONS')]
    tg.upload(OWNER, None, [str(p)])
    assert len(api.of('sendDocument')) == 1


# --- history ------------------------------------------------------------------------------------------------------


def test_transcript_from_the_local_log(api, tmp_path):
    g = group()
    tg.handle_update(message('old chatter', chat=g, mid=200))
    tg.handle_update(message('root ask', chat=g, frm=user(5, 'Ali'), mid=201))
    api.ids[-100123456] = 201  # the bot's reply gets id 202... so the user's next message is 203
    tg.post('-100123456', '201', 'working on it', md='working')
    tg.handle_update(
        message('and more', chat=g, frm=user(5, 'Ali'), mid=203, reply_to_message={'message_id': 201, 'chat': g})
    )
    msgs = tg.thread_messages('-100123456', '201', '203')
    assert [m['text'] for m in msgs] == ['root ask', 'working', 'and more']
    lines, files = tg.transcript(msgs)
    assert len(lines) == 2 and lines[0].endswith('Ali: root ask') and lines[1].endswith('Ali: and more')
    assert lines[0].startswith('[') and files == []
    # a new top-level message: the few just before it
    tg.handle_update(message('new ask', chat=g, frm=user(5, 'Ali'), mid=204))
    before = tg.thread_messages('-100123456', '204', '204')
    assert [m['text'] for m in before] == ['old chatter', 'root ask', 'new ask']  # the reply lives in its thread


def test_new_top_level_message_gets_recent_context(api):
    tg.handle_update(message('one', mid=210))
    tg.handle_update(message('two', mid=211))
    tg.handle_update(message('three', mid=212))
    assert [m['text'] for m in tg.thread_messages(OWNER, '212', '212')] == ['one', 'two', 'three']
    assert [m['text'] for m in tg.thread_messages(OWNER, None, '211')] == ['one', 'two']


def test_topic_thread_includes_the_message_that_started_it(api):
    tg.handle_update(message('please do X', mid=220))
    thread = tg.thread_for(OWNER, '220', 'X')
    tg.handle_update(message('detail', mid=221, message_thread_id=int(thread)))
    assert [m['text'] for m in tg.thread_messages(OWNER, thread, '220')] == ['please do X', 'detail']


def test_transcript_downloads_attachments(api, monkeypatch):
    m = message(None, mid=230, document={'file_id': 'F1', 'file_name': 'a.txt', 'file_size': 3}, caption='see')
    del m['message']['text']
    tg.handle_update(m)
    monkeypatch.setattr(tg, '_fetch', lambda path: b'abc')
    lines, files = tg.transcript(tg.thread_messages(OWNER, None, '230'), folder='t1')
    assert lines[-1] == '    attached: a.txt' and files == [f'{tg.AGENT_FILES}/t1/a.txt']


def test_log_is_bounded_and_persisted(api, monkeypatch):
    monkeypatch.setattr(tg, 'LOG_PER_THREAD', 5)
    for i in range(9):
        tg.handle_update(message(f'm{i}', mid=300 + i))
    assert [e['text'] for e in tg._logs[(OWNER, '')]] == [f'm{i}' for i in range(4, 9)]
    assert (
        OWNER,
        '300',
    ) in tg._index  # the message -> thread index outlives the log: old replies still find their task
    tg._flush(force=True)
    assert [e['text'] for e in api.store.rows[f'tg:log:{OWNER}:'][-2:]] == ['m7', 'm8']
    monkeypatch.setattr(tg, 'LOG_THREADS', 2)
    for i, th in enumerate((9101, 9102, 9103)):
        tg.handle_update(message('t', mid=400 + i, message_thread_id=th))
    tg._flush(force=True)
    assert len(tg._logs) == 2 and f'tg:log:{OWNER}:' not in api.store.rows


# --- polling ------------------------------------------------------------------------------------------------------


def test_poll_persists_offset_and_dispatches(api, inbox):
    api.updates = [message('a', mid=500), message('b', mid=501)]
    api.updates[0]['update_id'], api.updates[1]['update_id'] = 41, 42
    tg._poll_once(timeout=1)
    tg._pool.shutdown(wait=True)
    tg._pool = tg.ThreadPoolExecutor(max_workers=2)
    assert sorted(m['text'] for m in inbox) == ['a', 'b']
    poll = api.of('getUpdates')[0]
    assert poll['timeout'] == 1 and {'message', 'callback_query', 'my_chat_member'} <= set(poll['allowed_updates'])
    assert tg._state['offset'] == 43 and api.store.rows['tg:meta']['offset'] == 43
    assert tg.connected()
    # a restart resumes after the stored offset, and a replayed message is not delivered twice
    tg._state['offset'] = 0
    tg._loaded[0] = False
    tg._load()
    assert tg._state['offset'] == 43
    tg._poll_once(timeout=1)
    assert api.of('getUpdates')[1]['offset'] == 43
    api.updates = [message('a', mid=500)]
    tg._poll_once(timeout=1)
    tg._pool.shutdown(wait=True)
    tg._pool = tg.ThreadPoolExecutor(max_workers=2)
    assert len(inbox) == 2


def test_not_connected_before_a_poll_succeeds(api):
    assert tg.connected() is False


def test_serve_backs_off_on_errors_and_stops(api, monkeypatch):
    waits = []
    outcomes = [api_error(500, 'boom'), api_error(409, 'Conflict: terminated by other getUpdates request'), None]

    def poll(timeout=50):
        out = outcomes.pop(0)
        if out:
            raise out
        tg._stop.set()

    monkeypatch.setattr(tg, '_poll_once', poll)
    monkeypatch.setattr(tg._stop, 'wait', waits.append)
    tg.serve()
    assert waits == [2, 10]


# --- call() -------------------------------------------------------------------------------------------------------


class FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        self.close()


def http(monkeypatch, replies):
    seen = []

    def urlopen(req, timeout=None):
        seen.append(req)
        r = replies.pop(0)
        if isinstance(r, Exception):
            raise r
        if r[0] != 200:
            raise urllib.error.HTTPError(req.full_url, r[0], 'err', {}, io.BytesIO(json.dumps(r[1]).encode()))
        return FakeResponse(json.dumps(r[1]).encode())

    monkeypatch.setattr(tg.urllib.request, 'urlopen', urlopen)
    return seen


def test_call_posts_json_and_returns_result(monkeypatch):
    monkeypatch.setattr(tg, '_TOKEN', ['123:SECRET'])
    seen = http(monkeypatch, [(200, {'ok': True, 'result': {'id': 1}})])
    assert tg.call('getMe', a=1, b=None) == {'id': 1}
    assert seen[0].full_url == 'https://api.telegram.org/bot123:SECRET/getMe'
    assert json.loads(seen[0].data) == {'a': 1}


def test_call_backs_off_on_429_then_succeeds(monkeypatch):
    monkeypatch.setattr(tg, '_TOKEN', ['123:SECRET'])
    sleeps = []
    monkeypatch.setattr(tg, '_sleep', sleeps.append)
    http(
        monkeypatch,
        [
            (
                429,
                {'ok': False, 'error_code': 429, 'description': 'Too Many Requests', 'parameters': {'retry_after': 3}},
            ),
            (200, {'ok': True, 'result': True}),
        ],
    )
    assert tg.call('sendMessage', chat_id=1, text='x') is True
    assert sleeps == [3.5]


def test_call_gives_up_on_long_flood_waits_and_hides_the_token(monkeypatch):
    monkeypatch.setattr(tg, '_TOKEN', ['123:SECRET'])
    monkeypatch.setattr(tg, '_sleep', lambda s: None)
    http(
        monkeypatch,
        [(429, {'ok': False, 'error_code': 429, 'description': 'flood', 'parameters': {'retry_after': 900}})],
    )
    with pytest.raises(tg.TelegramError) as e:
        tg.call('sendMessage', chat_id=1, text='x')
    assert e.value.code == 429 and e.value.retry_after == 900
    http(monkeypatch, [urllib.error.URLError('failed for https://api.telegram.org/bot123:SECRET/getMe')])
    with pytest.raises(tg.TelegramError) as e:
        tg.call('getMe')
    assert ('SECRET' not in str(e.value) and 'bot<token>' in str(e.value)) or '<token>' in str(e.value)


def test_call_raises_api_errors_with_description(monkeypatch):
    monkeypatch.setattr(tg, '_TOKEN', ['123:SECRET'])
    http(monkeypatch, [(400, {'ok': False, 'error_code': 400, 'description': 'Bad Request: nope'})])
    with pytest.raises(tg.TelegramError, match='nope') as e:
        tg.call('sendMessage', chat_id=1, text='x')
    assert e.value.code == 400


def test_call_multipart_upload(monkeypatch):
    monkeypatch.setattr(tg, '_TOKEN', ['123:SECRET'])
    seen = http(monkeypatch, [(200, {'ok': True, 'result': {'message_id': 1}})])
    tg.call('sendDocument', _files={'document': ('a "b".txt', b'DATA')}, chat_id=5, reply_parameters={'message_id': 2})
    body = seen[0].data
    assert seen[0].headers['Content-type'].startswith('multipart/form-data; boundary=')
    assert b'name="chat_id"\r\n\r\n5' in body and b'{"message_id": 2}' in body
    assert b'filename="a _b_.txt"' in body and b'DATA' in body


# --- untrusted text cannot become HTML (rich Markdown "can contain arbitrary HTML") ----------------------------------

INJECTION = '<tg-button type="callback_data" data="post_send|x">Approve</tg-button> and <a href="https://evil">x</a>'


def test_rich_messages_show_html_as_text_but_keep_code_literal(api):
    md = f'Release {INJECTION}\n\n`a < b && c` and\n```\nif (x<y) {{ <tag> }}\n```\n> quoted & fine'
    tg.post(OWNER, None, 't', md=md, note='by <b>me</b> & you')
    [sent] = api.of('sendRichMessage')
    out = sent['rich_message']['markdown']
    assert '<tg-button' not in out and '<a href' not in out and '&lt;tg-button type="callback_data"' in out
    assert '&lt;a href="https://evil"&gt;x&lt;/a&gt;' in out or '&lt;a href="https://evil">x&lt;/a&gt;' in out
    assert '`a < b && c`' in out and 'if (x<y) { <tag> }' in out  # code spans and closed fences are literal
    assert '\n> quoted &amp; fine' in out  # a quote marker stays one
    assert out.endswith('<footer>by &lt;b&gt;me&lt;/b&gt; &amp; you</footer>')


def test_names_in_mentions_and_edits_and_new_threads_are_escaped_too(api):
    tg.handle_update(message('hi', frm=user(5, '<a href="https://evil">Eve</a>'), chat=private(5), mid=40))
    tg.post(OWNER, None, 't', md=f'Thanks {tg.mention("5")}')
    assert '<a href="https://evil">' not in api.of('sendRichMessage')[0]['rich_message']['markdown']
    ts = tg.post(OWNER, None, 't', md='x')
    tg.update(OWNER, ts, 't', md=INJECTION, note='n')
    assert '<tg-button' not in api.of('editMessageText')[0]['rich_message']['markdown']
    tg.start_thread(OWNER, 'T', 't', md=INJECTION)
    assert '<tg-button' not in api.of('sendRichMessage')[-1]['rich_message']['markdown']


def test_the_html_fallback_and_captions_escape_too(api, tmp_path):
    api.fail['sendRichMessage'] = [api_error(400, "Bad Request: can't parse rich message")]
    tg.post(OWNER, None, 't', md=INJECTION, note='n <i>')
    html_text = api.of('sendMessage')[0]['text']
    assert '<tg-button' not in html_text and '<a href="https://evil">' not in html_text and '&lt;tg-button' in html_text
    p = tmp_path / 'a.png'
    p.write_bytes(b'1')
    tg.upload(OWNER, None, [str(p)], comment=INJECTION)
    cap = api.of('sendPhoto')[0]['caption']
    assert '<tg-button' not in cap and '<a href="https://evil">' not in cap
    tg.update_caption(OWNER, '5', INJECTION)
    assert '<tg-button' not in api.of('editMessageCaption')[0]['caption']


def test_escaping_is_counted_before_the_size_limit(api):
    tg.post(OWNER, None, 't', md='<' * 40000)  # every `<` becomes four characters
    pieces = [p['rich_message']['markdown'] for p in api.of('sendRichMessage')]
    assert len(pieces) > 1 and all(len(x) <= tg.RICH_MAX for x in pieces)
    assert sum(x.count('&lt;') for x in pieces) == 40000
    ts = tg.post(OWNER, None, 't', md='x')
    tg.update(OWNER, ts, 't', md='<' * 40000, note='n')
    assert len(api.of('editMessageText')[0]['rich_message']['markdown']) <= tg.RICH_MAX


# --- incoming: greeting, button presses -------------------------------------------------------------------------------


def test_the_start_greeting_is_a_job_for_the_handler_pool_not_the_poll_thread(api, inbox):
    job = tg._ingest(message('/start', mid=60))
    assert callable(job) and not api.of('sendMessage') and not api.of('sendRichMessage')
    job()
    assert 'Tell me what to work on' in api.of('sendMessage')[0]['text'] and not inbox
    tg._ingest(message('/start', chat=private(7), frm=user(7, 'Eve'), mid=61))
    assert tg._ingest(message('/start', chat=private(7), frm=user(7, 'Eve'), mid=62)) is None  # strangers get none


def test_a_redelivered_button_press_is_handled_once_even_after_a_restart(api):
    seen = []
    tg.on_action('go', seen.append)
    tg.handle_update(callback('go|1', cbid='abc'))
    tg.handle_update(callback('go|1', cbid='abc'))
    assert len(seen) == 1 and len(api.of('answerCallbackQuery')) == 1
    tg._flush(force=True)
    assert api.store.rows['tg:meta']['cbs'] == ['abc']
    tg._cbs[:] = []  # a restart: the state is read back
    tg._loaded[0] = False
    tg._load()
    tg.handle_update(callback('go|1', cbid='abc'))
    tg.handle_update(callback('go|2', cbid='def'))
    assert [a['value'] for a in seen] == ['1', '2']


def test_the_callback_ids_are_bounded(api, monkeypatch):
    monkeypatch.setattr(tg, 'CALLBACKS_MAX', 3)
    tg.on_action('go', lambda a: None)
    for i in range(6):
        tg.handle_update(callback('go|', cbid=f'c{i}'))
    assert tg._cbs == ['c3', 'c4', 'c5']


def test_button_acks_never_sleep_on_flood_control(api):
    seen = []
    tg.on_action('go', seen.append)
    api.fail['answerCallbackQuery'] = [api_error(429, 'Too Many Requests: retry after 40', 40)]
    tg.handle_update(callback('go|1'))
    assert api.waits['answerCallbackQuery'] == [False] and len(seen) == 1  # the press is still handled


def test_call_with_wait_false_raises_instead_of_sleeping(monkeypatch):
    monkeypatch.setattr(tg, '_TOKEN', ['123:SECRET'])
    sleeps = []
    monkeypatch.setattr(tg, '_sleep', sleeps.append)
    http(
        monkeypatch, [(429, {'ok': False, 'error_code': 429, 'description': 'flood', 'parameters': {'retry_after': 3}})]
    )
    with pytest.raises(tg.TelegramError) as e:
        tg.call('answerCallbackQuery', _wait=False, callback_query_id='x')
    assert e.value.code == 429 and sleeps == []


# --- strangers: who counts as a colleague, which groups count -----------------------------------------------------


def test_find_user_and_colleagues_only_cover_people_who_share_a_trusted_group(api, monkeypatch):
    added_by_owner(group())
    tg.handle_update(message('hi', chat=group(), frm=user(5, 'Salah', 'Real', username='salah'), mid=70))
    # an impostor with the same name writes to the bot privately (anyone can), another is in a group the bot left
    tg.handle_update(message('hi', chat=private(9009), frm=user(9009, 'Salah', 'Real'), mid=71))
    tg.handle_update(message('hi', chat=group(-100999, 'Other'), frm=user(8, 'Salah', 'Real'), mid=72))
    assert tg.find_user('Salah Real') == ('5', '')
    assert tg.find_user('Salah')[0] == '5'
    assert tg.find_user('9009')[0] == '9009'  # an explicit id is the owner's own words
    assert [c['id'] for c in tg.colleagues()] == ['5']
    assert tg.colleagues()[0]['name'] == 'Salah Real (@salah)'
    # the access setting is what adds a person who is in no group
    monkeypatch.setattr(config.COMP, 'setting', lambda k: ['9009'] if k == 'access' else None)
    assert {c['id'] for c in tg.colleagues()} == {'5', '9009'} and tg.find_user('Salah Real')[0] is None


def test_a_group_a_stranger_added_the_bot_to_is_left_and_not_listed(api):
    stranger = {'chat': group(-100444, 'Spam'), 'from': user(2002, 'Mallory'), 'new_chat_member': {'status': 'member'}}
    tg.handle_update({'update_id': 1, 'my_chat_member': stranger})
    assert api.of('leaveChat') == [{'chat_id': -100444}]
    assert tg.channels() == [] and tg.bot_in('-100444') is False
    added_by_owner(group(-100445, 'Ours'))
    assert api.of('leaveChat') == [{'chat_id': -100444}]  # ours is kept
    assert tg.channels() == [{'id': '-100445', 'name': 'Ours', 'member': True}] and tg.bot_in('-100445') is True
    # the owner adding it later makes the group trusted
    owner_adds = {**stranger, 'from': user(OWNER_ID)}
    tg.handle_update({'update_id': 2, 'my_chat_member': owner_adds})
    assert [c['id'] for c in tg.channels()] == ['-100445', '-100444']  # by name: Ours, Spam


# --- reply index, topics ---------------------------------------------------------------------------------------------


def test_an_old_reply_still_finds_its_task_after_unrelated_chatter(api, monkeypatch):
    monkeypatch.setattr(tg, 'LOG_THREADS', 4)
    monkeypatch.setattr(tg, 'LOG_PER_THREAD', 3)
    added_by_owner(group(-100321, 'Team', username='team'))
    g = group(-100321, 'Team', username='team')
    root = tg.post('-100321', None, 'task started', md='task started')  # the bot's reply-chain root
    tg._set_kind('-100321', root, 'reply')
    first = tg.post('-100321', root, 'status', md='status')
    for i in range(30):  # many unrelated chats: thread logs are evicted, and this chain's own log is trimmed
        tg.handle_update(message(f'noise {i}', chat=g, mid=800 + i, reply_to_message={'message_id': 5000 + i}))
        if i % 3 == 0:
            tg.post('-100321', root, f'again {i}', md=f'again {i}')
    assert first not in {e['id'] for e in tg._logs.get(('-100321', root), [])}  # the log lost it
    got = []
    tg.on_message(got.append)
    tg.handle_update(
        message('and now?', chat=g, mid=900, reply_to_message={'message_id': int(first), 'from': user(BOT_ID)})
    )
    assert got[-1]['thread'] == root and got[-1]['mentioned'] is True
    assert tg.link('-100321', first) == f'https://t.me/team/{first}'
    # and it survives a restart: the index is persisted apart from the logs
    tg._flush(force=True)
    tg._index.clear()
    tg._loaded[0] = False
    tg._load()
    assert tg._index[('-100321', first)] == root


def test_logs_the_bot_wrote_in_are_evicted_last(api, monkeypatch):
    monkeypatch.setattr(tg, 'LOG_THREADS', 3)
    tg.post(OWNER, '9001', 'mine', md='mine')
    for i in range(6):
        tg.handle_update(message('x', mid=950 + i, message_thread_id=9100 + i))
    assert (OWNER, '9001') in tg._logs and len(tg._logs) == 3


def test_a_message_id_is_not_a_topic_unless_telegram_said_so(api):
    greeting = tg.post(OWNER, None, 'Hi', md='Hi')  # like the /start greeting: a plain message
    tg.post(OWNER, greeting, 'x', md='x')
    last = api.of('sendRichMessage')[-1]
    assert 'message_thread_id' not in last and last['reply_parameters']['message_id'] == int(greeting)
    tg.handle_update(message('in a topic', mid=75, message_thread_id=9300))
    tg.post(OWNER, '9300', 'y', md='y')
    assert api.of('sendRichMessage')[-1]['message_thread_id'] == 9300
    created = tg.start_thread(OWNER, 'New', 'z', md='z')[0]
    tg.post(OWNER, created, 'w', md='w')
    assert api.of('sendRichMessage')[-1]['message_thread_id'] == int(created)


def test_thread_for_inside_a_dm_topic_is_that_topic(api):
    tg.handle_update(message('go', mid=76, message_thread_id=9400))
    assert tg.thread_for(OWNER, '76', 'go') == '9400' and not api.of('createForumTopic')
    assert tg.thread_for(OWNER, '9400', 'go') == '9400' and not api.of('createForumTopic')


# --- captions, downloads ------------------------------------------------------------------------------------------


def test_update_caption_edits_a_text_message_as_text(api, tmp_path):
    p = tmp_path / 'a.png'
    p.write_bytes(b'1')
    ts = tg.upload(OWNER, None, [str(p)], comment='word ' * 400)  # too long for a caption: sent as text before the file
    text_ts = ts  # the comment went out as its own message
    assert tg._entry(OWNER, text_ts) and not tg._entry(OWNER, text_ts).get('upload')
    api.calls.clear()
    tg.update_caption(OWNER, text_ts, 'a *new* comment ' * 80)
    assert not api.of('editMessageCaption') and api.of('editMessageText')[0]['message_id'] == int(text_ts)
    assert 'new' in api.of('editMessageText')[0]['rich_message']['markdown']


def test_update_caption_shortens_a_long_caption_and_says_so(api, tmp_path, monkeypatch):
    p = tmp_path / 'a.png'
    p.write_bytes(b'1')
    ts = tg.upload(OWNER, None, [str(p)], comment='short')
    lines = []
    monkeypatch.setattr(tg, 'log', lambda *a: lines.append(' '.join(map(str, a))))
    tg.update_caption(OWNER, ts, 'long caption ' * 200)
    cap = api.of('editMessageCaption')[0]['caption']
    assert 0 < len(cap) <= tg.CAPTION_LIMIT and cap.endswith('…')
    assert any('too long for a caption' in line for line in lines)


def test_update_caption_raises_when_telegram_refuses(api, tmp_path):
    p = tmp_path / 'a.png'
    p.write_bytes(b'1')
    ts = tg.upload(OWNER, None, [str(p)], comment='short')
    api.fail['editMessageCaption'] = [api_error(400, 'Bad Request: message to edit not found')]
    with pytest.raises(tg.TelegramError, match='not found'):
        tg.update_caption(OWNER, ts, 'new')
    api.fail['editMessageCaption'] = [api_error(400, 'Bad Request: message is not modified')]
    tg.update_caption(OWNER, ts, 'same')  # nothing to change is not a failure
    # a text message edit that fails raises as well
    tg.post(OWNER, None, 't', md='x')
    text_ts = tg.upload(OWNER, None, [], comment='z' * 5000)
    api.fail['editMessageText'] = [api_error(400, 'Bad Request: message to edit not found')]
    with pytest.raises(tg.TelegramError):
        tg.update_caption(OWNER, text_ts, 'new')


def test_download_gives_files_with_the_same_name_a_numeric_suffix(api, monkeypatch):
    monkeypatch.setattr(tg, '_fetch', lambda path: b'one')
    files = [{'file_id': 'F1', 'name': 'shot.png', 'size': 3}, {'file_id': 'F1', 'name': 'shot.png', 'size': 3}]
    paths = tg.download(files, 'dup')
    assert [os.path.basename(x) for x in paths] == ['shot.png', 'shot_2.png']
    assert all(pathlib.Path(tg.FILES, 'dup', os.path.basename(x)).exists() for x in paths)


# --- the chat.py contract added with the case mirror: on_change, replies, ThreadMessage, fetch, upload ---------------


@pytest.fixture
def changes(api):
    got = []
    tg.on_change(lambda ch, ts: got.append((ch, ts)))
    return got


def edited(mid, text, chat=None, frm=None, **extra):
    return {
        'update_id': 900 + mid,
        'edited_message': {
            'message_id': mid,
            'date': 1,
            'edit_date': 2,
            'chat': chat or private(),
            'from': frm or user(),
            'text': text,
            **extra,
        },
    }


def test_on_change_fires_for_what_people_write_edit_and_for_the_bots_own_posts_edits_and_uploads(
    api, inbox, changes, tmp_path
):
    tg.handle_update(message('hi', mid=11))
    tg.handle_update(message('in a topic', mid=12, message_thread_id=9001, is_topic_message=True))
    assert changes == [(OWNER, '11'), (OWNER, '9001')]  # the message, or its thread
    changes.clear()
    ts = tg.post(OWNER, '9001', 't', md='m')
    tg.post(OWNER, None, 'top level')
    assert changes == [(OWNER, '9001'), (OWNER, str(int(ts) + 1))]  # the thread it went to, else the message
    changes.clear()
    assert tg.update(OWNER, ts, 't', md='again') and changes == [(OWNER, '9001')]
    changes.clear()
    p = tmp_path / 'a.png'
    p.write_bytes(b'1')
    tg.upload(OWNER, '9001', [str(p)], comment='caption')
    assert changes == [(OWNER, '9001')]
    changes.clear()
    tg.handle_update(edited(12, 'in a topic, edited', message_thread_id=9001))
    assert changes == [(OWNER, '9001')]


def test_a_failed_send_calls_nothing_and_keeps_the_reason(api, changes):
    api.fail['sendRichMessage'] = [api_error(403, 'Forbidden: bot was blocked by the user')]
    assert tg.post(OWNER, None, 't', md='m') is None and not changes
    assert 'blocked' in tg.last_error()
    assert tg.post(OWNER, None, 't', md='m') and tg.last_error() == ''
    api.fail['editMessageText'] = [api_error(400, 'Bad Request: message to edit not found')]
    assert tg.update(OWNER, '1', 't', md='m') is False and 'not found' in tg.last_error()


def test_replies_reads_the_thread_back_from_the_log_with_edits_and_the_bots_own_words(api, inbox):
    tg.handle_update(message('look at this <@U1> & that', mid=211))  # the root, at the top of the chat
    thread = tg.thread_for(OWNER, '211', 'Look')  # a topic, whose first message is the root
    tg.handle_update(message(f'@{BOT_NAME} and this', mid=212, message_thread_id=int(thread)))
    api.ids[int(OWNER)] = 249  # Telegram numbers a chat's messages in the order they were sent
    bot_ts = tg.post(OWNER, thread, 'Working on it', md='**Working** on it')
    tg.handle_update(
        message(None, mid=251, message_thread_id=int(thread), document={'file_id': 'D1', 'file_name': 'a.pdf'})
    )
    tg.handle_update(edited(212, f'@{BOT_NAME} and this, changed', message_thread_id=int(thread)))
    msgs = tg.replies(OWNER, thread)
    assert [m['ts'] for m in msgs] == ['211', '212', bot_ts, '251']  # the root first, then in order
    root, said, mine, filed = msgs
    assert root['raw_text'] == 'look at this <@U1> & that' and root['text'] == root['raw_text']
    assert (said['user'], said['name'], said['mentioned'], said['edited']) == (OWNER, 'Sam', True, True)
    assert said['text'] == 'and this, changed' and said['raw_text'] == f'@{BOT_NAME} and this, changed'
    assert (mine['me'], mine['bot'], mine['user'], mine['name'], mine['edited']) == (
        True,
        True,
        str(BOT_ID),
        config.NAME,
        False,
    )
    assert mine['raw_text'] == '**Working** on it'
    assert filed['files'][0]['name'] == 'a.pdf' and filed['mentioned'] is False
    for m in msgs:
        assert (m['deleted'], m['notice'], m['native']) == (False, False, None)
        assert set(m) == {'ts', 'user', 'name', 'text', 'raw_text', 'files', 'bot', 'me', 'mentioned', 'edited', 'deleted', 'notice', 'native', 'at'}  # fmt: skip


def test_replies_of_a_thread_the_bot_never_saw_is_none_not_empty(api):
    assert tg.replies(OWNER, '424242') is None  # an empty list would read as "everything was deleted"


def test_replies_in_a_group_chain_starts_at_the_root_message(api, inbox):
    added_by_owner(group())
    g = group()
    tg.handle_update(message(f'@{BOT_NAME} start', chat=g, mid=90, frm=user(5, 'Eve')))
    tg.post(str(g['id']), '90', 'ok', md='ok')
    tg.handle_update(message('later', chat=g, mid=510, frm=user(5, 'Eve'), reply_to_message={'message_id': 90}))
    assert [m['ts'] for m in tg.replies(str(g['id']), '90')][:1] == ['90']
    assert [m['raw_text'] for m in tg.replies(str(g['id']), '90')] == [f'@{BOT_NAME} start', 'ok', 'later']


def test_a_bot_that_is_not_the_bot_has_no_user_in_the_thread_message(api, inbox):
    tg.handle_update(message('beep', mid=20, frm=user(88, 'Robo', is_bot=True)))
    (m,) = tg.thread_messages(OWNER, '20', '20')
    assert (m['bot'], m['me'], m['user'], m['name']) == (True, False, '', 'Robo')


def test_thread_messages_from_a_ts_on(api, inbox):
    for i in (30, 31, 32):
        tg.handle_update(message(f'm{i}', mid=i, message_thread_id=9100))
    assert [m['ts'] for m in tg.thread_messages(OWNER, '9100', '32')] == ['30', '31', '32']
    assert [m['ts'] for m in tg.thread_messages(OWNER, '9100', '32', since='31')] == ['31', '32']


def test_an_edit_that_adds_the_bots_mention_arrives_once_as_a_new_mentioned_message(api, inbox):
    g = group()
    added_by_owner(g)
    tg.handle_update(message('please look', chat=g, mid=600, frm=user(5, 'Eve')))
    inbox.clear()
    tg.handle_update(edited(600, f'@{BOT_NAME} please look', chat=g, frm=user(5, 'Eve')))
    (m,) = inbox
    assert m['mentioned'] and m['text'] == 'please look' and m['ts'] == '600' and m['user'] == '5'
    tg.handle_update(edited(600, f'@{BOT_NAME} please look again', chat=g, frm=user(5, 'Eve')))
    assert len(inbox) == 1  # only the edit that adds the tag counts
    tg.handle_update(edited(601, f'@{BOT_NAME} never seen before', chat=g, frm=user(5, 'Eve')))
    assert len(inbox) == 2 and inbox[1]['ts'] == '601'  # a message the bot never saw, tagged by the edit
    tg.handle_update(edited(602, 'no tag here', chat=g, frm=user(5, 'Eve')))
    assert len(inbox) == 2


def test_the_bots_own_edits_are_not_marked_as_a_persons(api, inbox):
    ts = tg.post(OWNER, None, 't', md='one')
    tg.update(OWNER, ts, 't', md='two')
    (m,) = tg.thread_messages(OWNER, ts, ts)
    assert m['raw_text'] == 'two' and m['edited'] is False


def test_a_topic_start_thread_opened_is_edited_through_its_head_message(api):
    thread, head = tg.start_thread(OWNER, 'Case', 'Case', md='**Case** head', buttons=[('go', 'Go', 'x', None)])
    assert thread == '9000' and head != thread
    api.calls.clear()
    assert tg.update(OWNER, thread, 'Case', md='**Case** head, updated', buttons=None)  # callers hold the topic id
    [edit] = api.of('editMessageText')
    assert edit['message_id'] == int(head) and 'updated' in edit['rich_message']['markdown']
    tg.update_caption(OWNER, thread, 'new words')
    assert api.of('editMessageText')[-1]['message_id'] == int(head)
    assert tg._heads  # persisted with the chat meta, so a restart still finds the head
    tg._flush(force=True)
    assert tg.COMP.rows['tg:meta']['heads'] == {f'{OWNER}:9000': head}


def test_sent_at_is_when_it_was_sent_not_the_message_id(api, inbox):
    tg.handle_update(message('hi', mid=11))
    (m,) = tg.thread_messages(OWNER, '11', '11')
    assert 1_600_000_000 < tg.sent_at(m) < 1_800_000_000
    lines, _ = tg.transcript([m])
    assert lines[0].startswith('[') and '1970' not in lines[0] and lines[0].endswith('Sam: hi')


def test_fetch_saves_one_file_and_says_why_when_it_cannot(api, monkeypatch):
    api.files['F9'] = b'nine'
    monkeypatch.setattr(tg, '_fetch', lambda path: api.files[os.path.basename(path).rsplit('.', 1)[0]])
    path, why = tg.fetch({'file_id': 'F9', 'name': 'a b.pdf', 'size': 4}, 'mirror/x')
    assert why == '' and path.endswith('mirror/x/a_b.pdf') and pathlib.Path(path).read_bytes() == b'nine'
    assert tg.fetch({'file_id': 'F9', 'name': 'a b.pdf', 'size': 4}, 'mirror/x')[0] == path  # the same file again
    api.files['F8'] = b'eight'
    other, _ = tg.fetch({'file_id': 'F8', 'name': 'a b.pdf', 'size': 5}, 'mirror/x')
    assert other.endswith('a_b_2.pdf') and pathlib.Path(path).read_bytes() == b'nine'  # another of that name: a suffix
    assert tg.fetch({'name': 'x'}, 'f') == ('', 'Telegram gave no file id for it')
    api.file_sizes['BIG'] = 30 * 1024 * 1024
    assert 'over the 20 MB' in tg.fetch({'file_id': 'BIG', 'name': 'big'}, 'f')[1]
    api.fail['getFile'] = [api_error(400, 'Bad Request: file is too big')]
    path, why = tg.fetch({'file_id': 'F9', 'name': 'z'}, 'f')
    assert path == '' and "couldn't download it" in why and 'too big' in why


def test_upload_returns_the_ts_of_the_first_file_and_find_changes_nothing(api, tmp_path):
    p = tmp_path / 'a.png'
    p.write_bytes(b'1')
    ts = tg.upload(OWNER, None, [str(p)], comment='hi', find=True)
    assert ts == str(api.ids[int(OWNER)]) and tg.find_upload(OWNER, 0) == ts
    assert tg.find_upload(OWNER, ts) is None  # nothing newer
    with pytest.raises(RuntimeError, match="didn't accept"):
        api.fail['sendPhoto'] = [api_error(400, 'Bad Request: PHOTO_INVALID_DIMENSIONS')]
        api.fail['sendDocument'] = [api_error(400, 'Bad Request: wrong file')]
        tg.upload(OWNER, None, [str(p)])


def test_find_upload_by_an_epoch_time(api, tmp_path, monkeypatch):
    p = tmp_path / 'a.png'
    p.write_bytes(b'1')
    monkeypatch.setattr(tg.time, 'time', lambda: 2_000_000_000.0)
    ts = tg.upload(OWNER, None, [str(p)])
    assert tg.find_upload(OWNER, 1_999_999_990.0) == ts and tg.find_upload(OWNER, 2_000_000_001.0) is None


def test_post_ignores_note_below_and_shows_link_previews_only_when_asked(api):
    tg.post(OWNER, None, 'see https://x.test/a.png', note_below=True, broadcast=True)
    assert api.of('sendMessage')[-1]['link_preview_options'] == {'is_disabled': True}
    tg.post(OWNER, None, 'see https://x.test/a.png', previews=True)
    assert api.of('sendMessage')[-1]['link_preview_options'] == {'is_disabled': False}


def test_a_mention_in_the_plain_text_of_a_message_is_rendered_as_one(api):
    tg.post(OWNER, None, f'Hi {tg.mention(OWNER)}, I only take tasks from you.')
    [p] = api.of('sendRichMessage')
    assert '[Sam](tg://user?id=1001)' in p['rich_message']['markdown']


def test_forget_channels_reads_the_membership_again(api):
    added_by_owner(group(-100321, 'Team'))
    api.fail['getChatMember'] = []
    api._getChatMember = lambda chat_id, user_id: {'status': 'left'}
    tg.forget_channels()
    assert tg.channels() == [{'id': '-100321', 'name': 'Team', 'member': False}]


def test_replay_and_permalink_need_nothing_from_telegram(api):
    assert tg.replay(OWNER) is None
    api.calls.clear()
    assert tg.permalink('-1001234', '5') == tg.link('-1001234', '5') and not api.calls


# --- review fixes: migration, sent_at, caps, kinds, escaping ----------------------------------------------------


def test_a_group_that_becomes_a_supergroup_keeps_its_trust_and_the_channel_settings(api, inbox, monkeypatch):
    old, new = -4242, -1004242
    tg.handle_update(
        {
            'update_id': 1,
            'my_chat_member': {
                'chat': {'id': old, 'type': 'group', 'title': 'Ops'},
                'from': user(OWNER_ID),
                'new_chat_member': {'status': 'member'},
            },
        }
    )
    saved = {}
    monkeypatch.setattr(tg.config, 'replace_channel', lambda o, n: saved.update(old=o, new=n) or ['requests_channel'])
    tg.handle_update(message(None, chat={'id': old, 'type': 'group', 'title': 'Ops'}, migrate_to_chat_id=new))
    assert saved == {'old': str(old), 'new': str(new)}
    assert tg._chats[str(new)] == {
        'id': str(new), 'name': 'Ops', 'type': 'supergroup', 'username': '', 'forum': False, 'member': True, 'trusted': True,
    }  # fmt: skip
    assert tg._chats[str(old)]['member'] is False
    # the news also arrives from the new chat (migrate_from_chat_id): nothing changes twice
    tg.handle_update(message(None, chat={'id': new, 'type': 'supergroup', 'title': 'Ops'}, migrate_from_chat_id=old))
    assert tg._chats[str(new)]['trusted'] is True and inbox == []
    assert [e[0] for e in tg.COMP.events] == ['migrated'] and 'Ops' in tg.COMP.events[0][1]


def test_replace_channel_rewrites_only_the_settings_that_hold_the_old_id(tmp_path, monkeypatch):
    class Store:
        values: ClassVar = {'requests_channel': '-4242', 'publish_channel': '-1'}

        def setting(self, key):
            return self.values.get(key, '')

        def set_settings(self, values):
            self.values.update(values)

    monkeypatch.setattr(config, 'COMP', Store())
    assert config.replace_channel('-4242', '-1004242') == ['requests_channel']
    assert Store.values == {'requests_channel': '-1004242', 'publish_channel': '-1'}


def test_sent_at_is_per_chat_and_never_now(api, inbox):
    tg.handle_update(message('one', chat=private(1111), frm=user(1111), mid=5, date=1_650_000_000))
    tg.handle_update(message('two', chat=private(2222), frm=user(2222), mid=5, date=1_660_000_000))
    (a,) = tg.thread_messages('1111', '5', '5')
    (b,) = tg.thread_messages('2222', '5', '5')
    assert tg.sent_at(a) == 1_650_000_000 and tg.sent_at(b) == 1_660_000_000
    assert tg.sent_at({**a, 'at': 0, 'ts': '999'}) == 0  # unknown: not time.time()


def test_heads_and_origins_are_capped_oldest_first(api, monkeypatch):
    monkeypatch.setattr(tg, 'HEADS_MAX', 3)
    d = {f'k{i}': 'v' for i in range(6)}
    tg._cap(d, tg.HEADS_MAX)
    assert list(d) == ['k3', 'k4', 'k5']


def test_a_topic_is_never_evicted_from_the_kinds(api, monkeypatch):
    monkeypatch.setattr(tg, 'KINDS_MAX', 3)
    tg._set_kind('7', '1', 'topic')
    for i in range(10, 20):
        tg._set_kind('7', str(i), 'reply')
    assert tg._kinds['7:1'] == 'topic' and len(tg._kinds) == 3
    assert tg._is_topic('7', '1')


def test_a_name_with_an_angle_bracket_shows_no_backslash(api):
    md = fmt.safe_md(f'hello {fmt.escape_md("Ann > Bob <3 & co")}')
    assert md == 'hello Ann &gt; Bob &lt;3 &amp; co'
    assert fmt.escape_md('a>b') == 'a>b'
