"""The Slack transport behind bot/chat.py, and the rule that shared code only talks to chat."""

import glob
import inspect
import json
import os
import re

import pytest
from conftest import COMPANION_DIR, OWNER, receive
from test_settings import Granted

from bot import asks, chat, config, drafts, posts, prompts, publish, requests, routing, slack, t3, tasks
from bot import telegram as tg
from bot import whatsapp as wa

BOT = os.path.dirname(os.path.dirname(__file__)) + '/bot'
SLACK_ONLY = {'slack.py', 'slack_mirror.py', 'requests.py', 'errands.py', 'chat.py'}
BLOCK_KIT = re.compile(r"""['"]type['"]\s*:\s*['"](section|context|actions|markdown|mrkdwn|image|rich_text)['"]""")


def shared_modules():
    names = [os.path.basename(p) for p in glob.glob(f'{BOT}/*.py')]
    return [n for n in names if n not in SLACK_ONLY and not n.startswith(('telegram', 'whatsapp'))]


def test_shared_modules_never_touch_slack_itself():
    shared = shared_modules()
    assert len(shared) > 20
    for name in shared:
        with open(f'{BOT}/{name}') as f:
            src = f.read()
        assert not re.search(r'^\s*(from \. import [^\n]*\bslack\b|from \.slack import|import slack\b)', src, re.M), (
            name
        )
        assert 'slack_bolt' not in src and 'slack_sdk' not in src and 'app.client' not in src, name
        assert not re.search(r'<@\{|<@[A-Z]|<#\{|<#[A-Z]|startswith\([\'"]D[\'"]\)', src), name
        assert not BLOCK_KIT.search(src), name


def called_by_chat() -> set[str]:
    """The transport functions chat.py calls."""
    with open(f'{BOT}/chat.py') as f:
        called = set(re.findall(r'\b(?:_t|t|_on\([^()]*\))\.(\w+)', f.read()))
    return called - {
        'APP',
        'ACTS_AS_OWNER',
        'HISTORY',
        'KNOWS_DELETIONS',
        'GONE',
        'PUBLIC_BOT',
        'TOPICS',
        'OWN_ACCOUNT',
    }


def test_slack_implements_everything_chat_calls():
    called = called_by_chat() | {
        'channel_ref',
        'last_error',
        'permalink',
        'check_setup',
        'replay',
    }  # optional (getattr)
    assert {'post', 'upload', 'replies', 'on_change', 'thread_messages'} <= called
    for name in called:
        assert callable(getattr(slack, name)), name
    assert (slack.APP, slack.HISTORY, slack.ACTS_AS_OWNER, slack.KNOWS_DELETIONS) == ('Slack', True, True, True)
    assert (slack.PUBLIC_BOT, slack.TOPICS) == (False, False)
    assert chat.APP_IDS == config.APP_IDS == ('slack',) and chat.APP == 'Slack' and chat.slack_module() is slack


def shape(fn) -> list[tuple[str, inspect._ParameterKind, bool]]:
    """What a caller relies on: each parameter's kind and whether it has a default, and the names of those chat may
    pass by keyword (keyword-only or optional; required positional ones go by position)."""
    return [
        (p.name if p.kind is p.KEYWORD_ONLY or p.default is not p.empty else '', p.kind, p.default is not p.empty)
        for p in inspect.signature(fn).parameters.values()
    ]


@pytest.mark.parametrize('other', [tg, wa], ids=['telegram', 'whatsapp'])
def test_other_transports_implement_what_chat_calls_with_slacks_parameters(other):
    called = called_by_chat()
    assert {'post', 'upload', 'replies', 'on_change', 'thread_messages'} <= called
    differ = []
    for name in sorted(called):
        theirs, ours = getattr(slack, name, None), getattr(other, name, None)
        assert callable(ours), name
        if not callable(theirs):
            continue
        got, want = shape(ours), shape(theirs)
        extra = want[len(got) :]  # Slack's own optional extras, for Slack-only code (permalink's client)
        if got != want[: len(got)] or not all(has_default for _, _, has_default in extra):
            differ.append((name, got, want))
    assert not differ
    assert all(isinstance(t.GONE, tuple) and t.GONE for t in (slack, other))  # each app's own "gone" error texts
    assert chat.APP_IDS == ('slack',)  # the other transports are imported here, not run


def test_slack_transport_methods_take_their_options_by_keyword():
    for fn in (slack.post, slack.update, slack.start_thread, chat.post, chat.update, chat.start_thread, chat.upload):
        params = inspect.signature(fn).parameters
        kw = [n for n in ('md', 'note', 'buttons', 'broadcast', 'note_below', 'previews', 'find') if n in params]
        assert kw and all(params[n].kind is inspect.Parameter.KEYWORD_ONLY for n in kw), fn.__name__


# --- what comes in ------------------------------------------------------------------------------------------------


def event(**kw):
    return {'channel': 'C1', 'ts': '10.1', 'user': 'U_SALAH', 'text': '<@BCOMPANION> fix <https://x.io|the bug>', **kw}


def test_a_message_is_normalised_for_the_core():
    got = []
    slack._incoming(got.append, event(thread_ts='9.0', files=[{'id': 'F1'}]), True)
    [m] = got
    assert m == {
        'channel': 'C1', 'ts': '10.1', 'thread': '9.0', 'user': 'U_SALAH', 'text': 'fix the bug (https://x.io)',
        'raw_text': event()['text'], 'files': [{'id': 'F1'}], 'mentioned': True, 'dm': False, 'bot': False,
        'native': event(thread_ts='9.0', files=[{'id': 'F1'}]),
    }  # fmt: skip
    slack._incoming(got.append, event(ts='11.1', channel='D1', text='hi'), False)
    assert got[1]['dm'] and got[1]['thread'] is None and not got[1]['mentioned'] and got[1]['text'] == 'hi'
    assert chat.ask(got[0]['raw_text']) == got[0]['text']


def test_duplicates_bots_and_edits_are_dropped_before_the_handler():
    got = []
    slack._incoming(got.append, event(), True)
    slack._incoming(got.append, event(), False)  # the same message arriving as `message` as well as `app_mention`
    slack._incoming(got.append, event(ts='12.1', bot_id='B1'), False)
    slack._incoming(got.append, event(ts='13.1', subtype='message_changed'), False)
    slack._incoming(got.append, {'channel': 'C1', 'subtype': 'message_deleted', 'deleted_ts': '10.1'}, False)
    assert len(got) == 1


def test_an_edit_that_adds_the_tag_arrives_once_as_a_new_tagged_message():
    got = []
    edit = {
        'channel': 'C1',
        'subtype': 'message_changed',
        'message': {'ts': '14.1', 'user': 'U_SALAH', 'text': '<@BCOMPANION> do it'},
        'previous_message': {'ts': '14.1', 'user': 'U_SALAH', 'text': 'do it'},
    }
    slack._incoming(got.append, edit, False)
    slack._incoming(got.append, dict(edit), False)
    [m] = got
    assert (m['ts'], m['mentioned'], m['text']) == ('14.1', True, 'do it')


def test_every_message_event_and_every_post_is_a_change(fresh_bot, monkeypatch):
    seen = []
    monkeypatch.setattr(slack, '_watchers', [lambda ch, ts: seen.append((ch, ts))])
    slack._incoming(lambda m: None, event(thread_ts='9.0'), True)
    slack._incoming(lambda m: None, {'channel': 'C1', 'subtype': 'message_deleted', 'deleted_ts': '8.0'}, False)
    edit = {'channel': 'C1', 'subtype': 'message_changed', 'message': {'ts': '7.0', 'thread_ts': '6.0', 'text': 'x'}}
    slack._incoming(lambda m: None, edit, False)
    assert seen == [('C1', '9.0'), ('C1', '8.0'), ('C1', '6.0')]
    seen.clear()
    ts = chat.post('C2', '5.0', 'hi')
    chat.update('C2', ts, 'hi again')
    chat.upload('C2', '5.0', [__file__])
    assert seen == [('C2', '5.0'), ('C2', ts), ('C2', '5.0')]


def test_routing_takes_its_messages_from_chat():
    assert routing.route in slack._handlers
    assert any(m == 'poll_close' for m, _ in slack._actions)


def test_a_button_press_becomes_an_action():
    body = {
        'user': {'id': OWNER},
        'actions': [{'action_id': 'go', 'value': 'v'}],
        'channel': {'id': 'D_OWNER'},
        'container': {'message_ts': '3.0'},
        'message': {'ts': '3.0', 'thread_ts': '1.0'},
    }
    assert slack.action(body) == {
        'action': 'go', 'value': 'v', 'user': OWNER, 'channel': 'D_OWNER', 'ts': '3.0', 'thread': '1.0'
    }  # fmt: skip


def test_a_missed_dm_is_replayed_through_the_handler(fresh_bot, monkeypatch):
    got = []
    monkeypatch.setattr(slack, '_handlers', [got.append])
    history = [
        {'ts': '3.0', 'user': 'U_SALAH', 'text': 'and this'},
        {'ts': '2.0', 'user': 'U_SALAH', 'text': '<@BCOMPANION> this'},
        {'ts': '1.0', 'user': 'BCOMPANION', 'bot_id': 'B', 'text': 'earlier reply'},
    ]
    monkeypatch.setattr(fresh_bot, 'conversations_history', lambda **kw: {'messages': history})
    chat.replay('D_SALAHBOT')
    assert [(m['ts'], m['mentioned'], m['dm']) for m in got] == [('2.0', True, True), ('3.0', False, True)]


# --- what is read back --------------------------------------------------------------------------------------------


def test_thread_messages_are_normalised_with_slacks_own_kept(fresh_bot):
    fresh_bot.say('C1', '1.0', '1.0', 'U_SALAH', '<@BCOMPANION> look', files=[{'id': 'F1', 'name': 'a.png'}])
    fresh_bot.say('C1', '1.0', '2.0', 'U_SALAH', 'and <@U9>')
    chat.post('C1', '1.0', 'On it', md='On it')
    msgs = chat.replies('C1', '1.0')
    assert [(m['ts'], m['user'], m['me'], m['bot'], m['mentioned']) for m in msgs] == [
        ('1.0', 'U_SALAH', False, False, True),
        ('2.0', 'U_SALAH', False, False, False),
        ('1.0', 'BCOMPANION', True, True, False),  # FakeSlack numbers its own posts from 1.0
    ]
    first = msgs[0]
    assert (first['name'], first['text'], first['raw_text']) == ('Salah', 'look', '<@BCOMPANION> look')
    assert first['files'] == [{'id': 'F1', 'name': 'a.png'}] and first['native']['ts'] == '1.0'
    assert msgs[1]['text'] == 'and @U9'  # mentions read as names (FakeSlack names a stranger by id)
    assert not any(m['edited'] or m['deleted'] or m['notice'] for m in msgs)
    tomb = slack.thread_message({'ts': '4.0', 'subtype': 'tombstone', 'text': 'This message was deleted.'})
    join = slack.thread_message({'ts': '5.0', 'subtype': 'channel_join', 'user': 'U_ALI', 'text': 'joined'})
    assert tomb['deleted'] and not tomb['notice'] and join['notice'] and not join['deleted']


def test_lead_up_is_the_askers_own_untagged_run_before_the_tag():
    def m(ts, user, text, **kw):
        return slack.thread_message({'ts': ts, 'user': user, 'text': text, **kw})

    msgs = [
        m('1.0', 'U_SALAH', 'old words'),
        m('2.0', 'U_ALI', 'someone else'),
        m('3.0', 'U_SALAH', 'readme is too long'),
        m('4.0', 'U_SALAH', 'compare them'),
        m('5.0', 'U_SALAH', '<@BCOMPANION>'),
    ]
    assert [x['ts'] for x in chat.lead_up(msgs, 'U_SALAH', '5.0')] == ['3.0', '4.0']
    msgs.insert(4, m('4.5', 'U_SALAH', 'hi', subtype='channel_join'))
    assert chat.lead_up(msgs, 'U_SALAH', '5.0') == []


def test_since_last_fetches_the_replies_after_the_last_one_acted_on(monkeypatch, fresh_bot):
    seen = {}

    def replies(**kw):
        seen.update(kw)
        return {
            'messages': [
                {'ts': '10.0', 'user': 'U_SALAH', 'text': 'old'},
                {'ts': '11.0', 'user': 'U_SALAH', 'text': 'new'},
            ]
        }

    monkeypatch.setattr(fresh_bot, 'conversations_replies', replies)
    task = {'channel': 'C1', 'thread_ts': '9.0', 'trigger_ts': '10.0', 'seen_ts': None}
    lines, _ = tasks.since_last(task, '12.0', 'f')
    assert seen['oldest'] == '10.0' and seen['limit'] == 200 and seen['ts'] == '9.0'
    assert len(lines) == 1 and lines[0].endswith('Salah: new')
    seen.clear()
    chat.thread_messages('C1', '9.0', '12.0')  # no cursor: no `oldest`
    assert 'oldest' not in seen


def test_a_transcript_reads_slacks_own_message(fresh_bot):
    app = {
        'ts': '1.0',
        'bot_id': 'B9',
        'bot_profile': {'name': 'Sentry'},
        'text': 'Error',
        'attachments': [{'text': 'x'}],
    }
    lines, _ = chat.transcript([slack.thread_message(app)])
    assert lines[0].endswith('] Sentry (app): Error\nx')


# --- what goes out ------------------------------------------------------------------------------------------------


def test_buttons_become_an_actions_block_and_start_thread_is_a_top_level_post(fresh_bot):
    thread, ts = chat.start_thread(
        'D_OWNER', 'Title', 'fallback', md='**hi**', note='see [docs](https://d.io)',
        buttons=[('go', 'Go', 'v', 'primary'), ('no', 'No', 'v', None)],
    )  # fmt: skip
    assert thread == ts == '1.0'
    [m] = fresh_bot.messages
    assert m['thread_ts'] is None and m['unfurl_links'] is False and m['unfurl_media'] is False
    assert [b['type'] for b in m['blocks']] == ['markdown', 'context', 'actions']
    assert m['blocks'][1]['elements'][0]['text'] == 'see <https://d.io|docs>'
    assert [(e['action_id'], e.get('style')) for e in m['blocks'][2]['elements']] == [('go', 'primary'), ('no', None)]
    assert chat.update('D_OWNER', ts, 'done', note='done')  # no buttons: they are removed
    assert [b['type'] for b in fresh_bot.updates[-1]['blocks']] == ['context']
    chat.post('C1', None, 'x', md='a', previews=True)  # media links unfurl, as cards always did
    assert 'unfurl_media' not in fresh_bot.messages[-1] and fresh_bot.messages[-1]['unfurl_links'] is False


def test_a_note_line_keeps_slack_links_in_its_notification_text(fresh_bot):
    chat.note_only('C1', '1.0', ':link: Opened [PR #5](https://gh/5)')
    m = fresh_bot.messages[-1]
    assert m['text'] == 'Opened <https://gh/5|PR #5>'
    assert m['blocks'] == [
        {'type': 'context', 'elements': [{'type': 'mrkdwn', 'text': m['text'].join([':link: ', ''])}]}
    ]


def test_a_refused_post_says_why_slack_refused(fresh_bot, monkeypatch):
    def refuse(**kw):
        raise RuntimeError('The server responded with: {"ok": false, "error": "not_in_channel"}')

    monkeypatch.setattr(fresh_bot, 'chat_postMessage', refuse)
    assert chat.post('C_TECH', None, 'Hello', md='Hello') is None
    assert 'not_in_channel' in chat.last_error()


def test_an_upload_finds_its_message_only_for_a_top_level_video_when_asked(fresh_bot, tmp_path, monkeypatch):
    calls = []
    monkeypatch.setattr(fresh_bot, 'files_info', lambda file: calls.append(file) or {'file': {'shares': {}}})
    monkeypatch.setattr(slack, 'SHARE_TRIES', 2)
    monkeypatch.setattr(slack.time, 'sleep', lambda s: None)
    shot, clip = tmp_path / 'a.png', tmp_path / 'b.mp4'
    shot.write_bytes(b'x')
    clip.write_bytes(b'x')
    assert chat.upload('C1', None, [str(shot)], '**hi** [x](https://x.io)', find=True) is None
    assert fresh_bot.uploads[-1]['initial_comment'] == '*hi* <https://x.io|x>'  # Markdown -> mrkdwn
    assert chat.upload('C1', '1.0', [str(clip)], find=True) is None and calls == []
    assert chat.upload('C1', None, [str(clip)], find=True) is None and len(calls) == 2


def test_update_caption_rewrites_the_comment_of_a_files_message(fresh_bot):
    chat.update_caption('C1', '3.0', '**New** text')
    assert fresh_bot.updates[-1] == {'channel': 'C1', 'ts': '3.0', 'text': '*New* text'}


TEAM = [
    {'id': 'U_REEM', 'real_name': 'Reem AlWesmi', 'profile': {'display_name': 'reemw'}},
    {'id': 'U_REEMA', 'real_name': 'Reema Saleh', 'profile': {}},
    {'id': 'U_SARA1', 'real_name': 'Sara Ali', 'profile': {}},
    {'id': 'U_SARA2', 'real_name': 'Sara Omar', 'profile': {}},
    {'id': 'U_NOURA', 'real_name': 'نورة الحربي', 'profile': {}},
    {'id': 'U_HERE', 'real_name': 'Here', 'profile': {'display_name': 'channel'}},
]


@pytest.fixture
def team(fresh_bot, monkeypatch):
    monkeypatch.setattr(slack, '_people', {'at': 9e12, 'list': list(TEAM), 'by_id': {u['id']: u for u in TEAM}})
    return fresh_bot


@pytest.mark.parametrize(
    ('said', 'sent'),
    [
        ('@Reem AlWesmi, do you have it?', '<@U_REEM>, do you have it?'),  # full name, comma after
        ('ask @reemw please', 'ask <@U_REEM> please'),  # display name, any case
        ('thanks @Reem.', 'thanks <@U_REEM>.'),  # unique first name, full stop after
        ('@Reema Saleh and @Reem AlWesmi', '<@U_REEMA> and <@U_REEM>'),  # longest match, not "@Reem" + "a Saleh"
        ('@Sara can you check?', '@Sara can you check?'),  # two Saras: ambiguous, left as text
        ('@Sara Omar can you check?', '<@U_SARA2> can you check?'),
        ('مرحبا @نورة الحربي، شكرا', 'مرحبا <@U_NOURA>، شكرا'),  # Arabic name
        ('@نورة?', '<@U_NOURA>?'),  # Arabic first name
        ('run `@Reem AlWesmi` and\n```\n@Reem\n```', 'run `@Reem AlWesmi` and\n```\n@Reem\n```'),  # code
        ('mail ali@reemw.com or https://x.com/@reemw', 'mail ali@reemw.com or https://x.com/@reemw'),  # email and URL
        ('<@U_REEM> and <!here>', '<@U_REEM> and <!here>'),  # already Slack tokens
        ('@here @channel @everyone', '@here @channel @everyone'),  # never a broadcast, even a member named so
        ('@Reemx and @Nobody', '@Reemx and @Nobody'),  # no member by that name
    ],
)
def test_a_plain_at_name_becomes_a_real_mention_on_slack(team, said, sent):
    assert slack.tag_names(said) == sent


def test_every_slack_send_tags_names_and_other_apps_do_not(team, tmp_path):
    chat.post('C1', None, 'hi @Reem AlWesmi', md='@Reem AlWesmi, do you?', note='for @reemw')
    m = team.messages[-1]
    assert m['text'] == 'hi <@U_REEM>' and m['blocks'][0]['text'] == '<@U_REEM>, do you?'
    assert m['blocks'][1]['elements'][0]['text'] == 'for <@U_REEM>'
    chat.update('C1', '1.0', '@Reem AlWesmi', md='@Reem AlWesmi')
    assert team.updates[-1]['blocks'][0]['text'] == '<@U_REEM>'
    chat.update_caption('C1', '3.0', 'see @Reem AlWesmi')
    assert team.updates[-1]['text'] == 'see <@U_REEM>'
    (tmp_path / 'a.png').write_bytes(b'x')
    chat.upload('C1', None, [str(tmp_path / 'a.png')], 'for @Reem AlWesmi')
    assert team.uploads[-1]['initial_comment'] == 'for <@U_REEM>'
    assert not hasattr(tg, 'tag_names') and not hasattr(wa, 'tag_names')  # their own mention formats


# --- people, places and the connection ----------------------------------------------------------------------------


def test_people_and_places_helpers(fresh_bot):
    assert chat.mention('U1') == '<@U1>' and chat.channel_ref('C1') == '<#C1>'
    assert chat.is_dm('D1') and not chat.is_dm('C1')
    assert chat.thread_for('C1', '5.0', 'title') == '5.0'
    assert chat.open_dm('U_ALI') == 'D_U_ALI' and chat.dm_owner() == 'D_OWNER'
    assert chat.permalink('C1', '1.0') == 'https://x.slack.com/archives/C1/p1'
    assert chat.find_user('Ali Example') == ('U_ALI', '')


def test_connect_learns_the_workspace_and_check_setup_names_missing_scopes(fresh_bot, monkeypatch):
    granted = Granted(','.join(s for s in slack.wanted_scopes('bot') if s != 'im:read'))
    granted['user_id'] = 'BCOMPANION'
    monkeypatch.setattr(fresh_bot, 'auth_test', lambda: granted)
    monkeypatch.setattr(slack, 'WORKSPACE', '')
    assert chat.connect() == 'https://x.slack.com/' == chat.workspace()
    assert chat.link('C1', '10.5') == 'https://x.slack.com/archives/C1/p105'
    [(problem, fix)] = chat.check_setup()  # the user token's auth.test has no scope header: unknown, not missing
    assert problem == 'The Slack app is missing bot scopes: im:read' and fix.startswith('Add them under OAuth')


def test_the_heartbeat_names_the_chat_app(fresh_bot):
    publish.now()
    with open(os.path.join(COMPANION_DIR, 'heartbeat.json')) as f:
        beat = json.load(f)
    assert beat['app'] == 'slack' and beat['connected'] is False


def test_the_heartbeat_has_every_key_the_hub_reads(fresh_bot):
    publish.now()
    with open(os.path.join(COMPANION_DIR, 'heartbeat.json')) as f:
        beat = json.load(f)
    assert set(beat) == {
        'name', 'agent', 'at', 'since', 'connected', 'app', 'apps', 'connections', 'mode', 'workspace', 'channels',
        'people', 'github', 'agent_up',
    }  # fmt: skip
    assert set(beat['github']) == {'ready', 'bot', 'accounts', 'at', 'error', 'people', 'repos'}


# --- capabilities, and Slack exactly as before the seam -----------------------------------------------------------


@pytest.fixture
def no_owner_token(monkeypatch):
    monkeypatch.setattr(chat, 'ACTS_AS_OWNER', False)
    seen = []
    for name in ('notice', 'tagged_in_dm', 'tagged_in_thread', 'guest_tagged'):
        monkeypatch.setattr(requests, name, lambda *a, _n=name: seen.append(_n))
    return seen


def test_without_the_owner_token_the_owner_acting_branches_are_skipped(no_owner_token, fresh_bot, monkeypatch):
    started = []
    monkeypatch.setattr('bot.tasks.start', lambda *a: started.append(a))
    receive({'channel': 'C9', 'ts': '1.1', 'user': 'U_SALAH', 'text': 'lunch?'}, False)  # not for the bot: no notice()
    receive({'channel': 'D_OWNER', 'ts': '2.1', 'user': OWNER, 'text': 'check the queue'}, False)
    assert no_owner_token == [] and [a[3] for a in started] == ['check the queue']


def test_channels_are_clickable_references_on_slack(fresh_bot):
    assert posts.where({'channel': 'C1'}, md=True) == '<#C1>' and posts.where({'channel': 'C1'}) == '#general'
    assert posts.where({'channel': 'C1', 'to': ['U_ALI']}, md=True) == '<@U_ALI> by DM'
    assert posts.preview_md({'channel': 'C1', 'text': 'hi'}).startswith('**To <#C1>:**')
    _, problem = posts.parse({'channel': 'C_ELSEWHERE', 'text': 'x'})
    assert problem.startswith('I am not in <#C_ELSEWHERE>. Invite me there with `/invite @Companion`')


def test_other_transports_name_channels_in_plain_text(monkeypatch):
    other = type('T', (), {'channel_name': staticmethod(lambda c: 'Team chat' if c == '-1' else '')})
    monkeypatch.setitem(chat._transports, 'telegram', other)
    assert chat.channel_ref('-1') == '#Team chat' and chat.channel_ref('-2') == '#-2'
    assert chat.slack_module('-1') is None and chat.slack_module('C1') is slack
    monkeypatch.setattr(chat, 'channels', lambda: [{'id': '-1', 'name': 'Team', 'member': False}])
    _, problem = posts.parse({'channel': '-1', 'text': 'x'})
    assert problem.startswith('I am not in #Team chat. Add me to that group') and '/invite' not in problem


def test_an_ask_names_its_channel_as_a_link(t3_quiet, monkeypatch, fresh_bot):
    monkeypatch.setattr(t3, 'start_thread', lambda project, title, message, fast=False: ('T_ASK', ''))
    with open(os.path.join(config.COMP.asks_dir, 'a.json'), 'w') as f:
        f.write('{"text": "Announce it", "channel": "C_TECH"}')
    asks.tick()
    assert 'for <#C_TECH>' in fresh_bot.messages[0]['blocks'][0]['text']


def test_draft_messages_link_the_channel_and_keep_the_hint_under_the_buttons(fresh_bot):
    head, foot, buttons = drafts._buttons('k', 2, {'status': 'pending'})
    assert head == '**Draft for <#C_UPDATES>** · revision 2'
    assert chat.post('D_OWNER', None, 'Post or discard', md=head, note=foot, buttons=buttons, note_below=True)
    assert [b['type'] for b in fresh_bot.messages[-1]['blocks']] == ['markdown', 'actions', 'context']


def test_the_agent_is_told_the_whole_thread_only_where_the_app_gives_it(monkeypatch):
    slack_text = prompts.task('x', 'Sam', 'a channel', ['l'], [], 'f', 'C1', [], '')
    assert 'The whole thread (use your Slack tools only if you need more)' in slack_text
    monkeypatch.setitem(chat._transports, 'telegram', type('T', (), {'HISTORY': False, 'APP': 'Telegram'}))
    got = prompts.task('x', 'Sam', 'a group', ['l'], [], 'f', '-1', [], '', conversation='-1')
    assert 'as far as I have seen it' in got and 'whole thread' not in got and 'Slack' not in got
