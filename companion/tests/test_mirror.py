"""The case thread's copy of a colleague's thread (bot/mirror.py): every message, anyone's, exactly as it is there,
with who wrote it, where and when; edits and deletions follow; each copy in an explicit state."""

import json

import pytest
from conftest import agent_sends, receive, set_settings
from sqlalchemy import select

from bot import cases, config, machine, mirror, publish, slack, state, summary, t3, tasks
from tables import ThreadLine

SALAH_DM = 'D_U_SALAH'


@pytest.fixture
def case(monkeypatch, t3_quiet, fresh_bot, tmp_path):
    """Salah messaged the bot in his DM: his task, with its case head in the owner's DM."""
    monkeypatch.setattr(t3, 'triage', lambda prompt: {'ok': True, 'result': 'It is checking.'})
    monkeypatch.setattr(tasks, 'history_with', lambda uid, now=None: [])

    def fetch(f, folder):
        if f['name'] == 'broken.pdf':
            return '', "couldn't download it: 403"
        p = tmp_path / f['name']
        p.write_bytes(b'x')
        return str(p), ''

    monkeypatch.setattr(slack, 'fetch', fetch)
    monkeypatch.setattr(slack, 'WORKSPACE', 'https://x.slack.com/')
    set_settings({'access': ['U_SALAH', 'U_ALI']})
    first = {'ts': '60.1', 'user': 'U_SALAH', 'text': 'Hi, how many trees offset 1 MW?'}
    fresh_bot.threads[(SALAH_DM, '60.1')] = [first]
    monkeypatch.setattr(slack, 'thread_messages', lambda ch, tts, trigger, since=None: [slack.thread_message(first)])
    tasks.start(SALAH_DM, '60.1', '60.1', first['text'], guest='U_SALAH')
    return state.state['tasks'][state.key(SALAH_DM, '60.1')]


def copies(bot, t):
    """The copies in the case's copy thread, in order: (head line, body JSON), uploads included."""
    out = []
    for m in bot.sent:
        if m.get('channel') != 'D_OWNER' or m.get('thread_ts') != t['case']['copy']['ts']:
            continue
        blocks = json.loads(m['blocks']) if isinstance(m.get('blocks'), str) else m.get('blocks') or []
        head = blocks[0]['elements'][-1]['text'] if blocks and blocks[0]['type'] == 'context' else ''
        if '  ·  ' in head:
            out.append((head, json.dumps(blocks[1:], ensure_ascii=False), m))
    return out


def say(bot, t, ts, user, text, files=None):
    receive(bot.say(SALAH_DM, '60.1', ts, user, text, files), '<@BCOMPANION>' in text)


def test_the_case_opens_with_a_copy_of_the_first_message_who_where_and_when(case, fresh_bot):
    (head, body, m), (line, progress, _) = copies(fresh_bot, case)
    assert line.startswith('*Companion*') and 'thinking' in progress  # its progress line there, copied too
    assert head.startswith('*Salah*  ·  <https://x.slack.com/archives/D_U_SALAH/p601|DM with Companion>  ·  <!date^60^')
    assert 'Hi, how many trees offset 1 MW?' in body
    assert m['blocks'][0]['elements'][0] == {
        'type': 'image',
        'image_url': 'https://img/U_SALAH.png',
        'alt_text': 'Salah',
    }
    assert case['mirror']['copies']['60.1']['state'] == 'copied'


def test_everything_said_in_the_thread_is_copied_in_order_files_too(case, fresh_bot):
    say(fresh_bot, case, '60.5', 'U_SALAH', 'fyi <@BCOMPANION>', [{'id': 'F9', 'name': 'TDF.xlsx', 'url_private': 'u'}])
    say(fresh_bot, case, '60.6', 'U_ALI', 'looks right to me')
    agent_sends(case, {'type': 'message', 'to': 'Salah', 'text': 'About 3,000 trees a year.'})
    heads = [(h.split('  ·  ')[0], b) for h, b, _ in copies(fresh_bot, case)]
    said = [(who, next(s for s in ('trees offset', 'fyi', 'looks right', '3,000') if s in b)) for who, b in heads
            if any(s in b for s in ('trees offset', 'fyi', 'looks right', '3,000'))]  # fmt: skip
    assert said == [('*Salah*', 'trees offset'), ('*Salah*', 'fyi'), ('*Ali*', 'looks right'),
                    ('*Companion*', '3,000')]  # fmt: skip
    (up,) = fresh_bot.uploads
    assert [f['filename'] for f in up['file_uploads']] == ['TDF.xlsx'] and 'fyi @BCOMPANION' in up['blocks']
    c = case['mirror']['copies']['60.5']
    assert c['copy'] == '1.5' and c['files'][0]['state'] == 'sent'  # where the upload landed, for edits


def test_a_mention_in_a_copy_is_plain_text_and_buttons_stay_behind(case, fresh_bot):
    rich = [{'type': 'rich_text', 'elements': [{'type': 'rich_text_section', 'elements': [
        {'type': 'user', 'user_id': 'U_OWNER'}, {'type': 'text', 'text': ' look'}]}]},
        {'type': 'actions', 'elements': [{'type': 'button', 'action_id': 'x'}]}]  # fmt: skip
    fresh_bot.threads[(SALAH_DM, '60.1')].append({'ts': '60.7', 'user': 'U_SALAH', 'text': '<@U_OWNER> look',
                                                  'blocks': rich})  # fmt: skip
    mirror.sync(case)
    _, body, _ = copies(fresh_bot, case)[-1]
    assert '"text": "@Sam"' in body and 'U_OWNER' not in body and 'button' not in body


def test_an_edit_updates_the_copy_and_a_deletion_says_so(case, fresh_bot):
    say(fresh_bot, case, '60.5', 'U_SALAH', 'its 1 MW')
    copy_ts = case['mirror']['copies']['60.5']['copy']
    msg = next(m for m in fresh_bot.threads[(SALAH_DM, '60.1')] if m['ts'] == '60.5')
    msg.update(text='its 2 MW', edited={'user': 'U_SALAH', 'ts': '61.0'})
    receive({'channel': SALAH_DM, 'subtype': 'message_changed', 'message': dict(msg)}, False)
    edit = [u for u in fresh_bot.updates if u['ts'] == copy_ts][-1]
    assert edit['ts'] == copy_ts and 'its 2 MW' in json.dumps(edit) and '_edited_' in json.dumps(edit)
    assert case['mirror']['copies']['60.5']['state'] == 'edited'
    fresh_bot.threads[(SALAH_DM, '60.1')].remove(msg)
    receive({'channel': SALAH_DM, 'subtype': 'message_deleted', 'deleted_ts': '60.5',
                   'previous_message': dict(msg)}, False)  # fmt: skip
    gone = [u for u in fresh_bot.updates if u['ts'] == copy_ts][-1]
    assert gone['ts'] == copy_ts and 'Salah* deleted this message' in json.dumps(gone)
    assert case['mirror']['copies']['60.5']['state'] == 'deleted'


def test_syncing_again_changes_nothing(case, fresh_bot):
    say(fresh_bot, case, '60.5', 'U_SALAH', 'hello')
    n, u = len(fresh_bot.messages), len(fresh_bot.updates)
    mirror.sync(case)
    mirror.sweep()
    assert (len(fresh_bot.messages), len(fresh_bot.updates)) == (n, u)


def test_a_copy_slack_refuses_is_retried_and_the_order_kept(case, fresh_bot, monkeypatch):
    post = fresh_bot.chat_postMessage

    def down(**kw):
        if kw['channel'] == 'D_OWNER':
            raise RuntimeError('ratelimited')
        return post(**kw)

    monkeypatch.setattr(fresh_bot, 'chat_postMessage', down)
    fresh_bot.say(SALAH_DM, '60.1', '60.5', 'U_SALAH', 'one')
    fresh_bot.say(SALAH_DM, '60.1', '60.6', 'U_SALAH', 'two')
    mirror.sync(case)
    copies_now = case['mirror']['copies']
    assert copies_now['60.5']['state'] == 'failed' and '60.6' not in copies_now  # two waits for one
    monkeypatch.setattr(fresh_bot, 'chat_postMessage', post)
    mirror.sync(case)
    bodies = [b for _, b, _ in copies(fresh_bot, case)]
    assert 'one' in bodies[-2] and 'two' in bodies[-1]
    assert copies_now['60.5']['state'] == 'copied' and copies_now['60.6']['state'] == 'copied'


def test_a_file_that_cannot_be_passed_on_is_named_with_why(case, fresh_bot):
    say(fresh_bot, case, '60.5', 'U_SALAH', 'see this', [{'id': 'F8', 'name': 'broken.pdf'}])
    body = next(b for _, b, _ in copies(fresh_bot, case) if 'see this' in b)
    assert not fresh_bot.uploads and 'see this' in body and "broken.pdf held (couldn't download it: 403)" in body


def test_a_case_from_before_the_mirror_copies_only_what_comes_next(case, fresh_bot):
    del case['mirror']
    fresh_bot.say(SALAH_DM, '60.1', '60.5', 'U_SALAH', 'old news')
    mirror.sync(case)
    say(fresh_bot, case, '60.6', 'U_SALAH', 'new news')
    bodies = [b for _, b, _ in copies(fresh_bot, case)]
    assert not any('old news' in b for b in bodies) and any('new news' in b for b in bodies)


def test_an_errand_or_a_task_without_a_case_is_not_mirrored(case):
    assert mirror.follows(case)
    errand = dict(
        case, case={'head': 'errand', 'mode': 'private', 'copy': None, 'private': {'ch': 'D_OWNER', 'ts': '9.0'}}
    )
    assert not mirror.follows(errand) and not mirror.follows({**case, 'case': None})
    assert machine.is_colleague(case)


def test_an_upload_slack_wont_take_blocks_for_carries_the_copy_as_a_comment(case, fresh_bot, monkeypatch):
    upload = fresh_bot.files_upload_v2

    def no_blocks(**kw):
        if 'blocks' in kw:
            raise RuntimeError('invalid_blocks')
        return upload(**kw)

    monkeypatch.setattr(fresh_bot, 'files_upload_v2', no_blocks)
    say(fresh_bot, case, '60.5', 'U_SALAH', 'the sheet', [{'id': 'F9', 'name': 'TDF.xlsx', 'url_private': 'u'}])
    (up,) = fresh_bot.uploads
    assert up['initial_comment'].startswith('*Salah*  ·  ') and up['initial_comment'].endswith('the sheet')
    assert case['mirror']['copies']['60.5']['files'][0]['state'] == 'sent'


def test_a_link_preview_slack_adds_later_is_not_an_edit(case, fresh_bot):
    say(fresh_bot, case, '60.5', 'U_SALAH', 'see https://example.com')
    msg = next(m for m in fresh_bot.threads[(SALAH_DM, '60.1')] if m['ts'] == '60.5')
    msg['attachments'] = [{'from_url': 'https://example.com', 'text': 'Example Domain'}]
    n = len(fresh_bot.updates)
    mirror.sync(case)
    assert len(fresh_bot.updates) == n and case['mirror']['copies']['60.5']['state'] == 'copied'


def _stream(fresh_bot, ts, text):
    """Another app edits its message (an answer streamed word by word): the thread changes, the mirror hears of it."""
    msg = next(m for m in fresh_bot.threads[(SALAH_DM, '60.1')] if m['ts'] == ts)
    msg.update(text=text)
    receive({'channel': SALAH_DM, 'subtype': 'message_changed', 'message': dict(msg)}, False)


def test_a_streamed_answer_is_copied_once_whole_not_at_every_word(case, fresh_bot, monkeypatch):
    monkeypatch.setattr(mirror, 'EDIT_SETTLE', 20)
    clock = [1000.0]
    monkeypatch.setattr(mirror.time, 'time', lambda: clock[0])
    say(fresh_bot, case, '60.5', 'U_SALAH', 'The')
    copy_ts = case['mirror']['copies']['60.5']['copy']
    posted, updated = len(fresh_bot.messages), len(fresh_bot.updates)
    for i, words in enumerate(('The letter', 'The letter reads', 'The letter reads well.')):
        clock[0] += 2 + i
        _stream(fresh_bot, '60.5', words)
    assert (len(fresh_bot.messages), len(fresh_bot.updates)) == (posted, updated)  # still changing: nothing yet
    clock[0] += 21
    mirror.sweep()
    edits = [u for u in fresh_bot.updates if u['ts'] == copy_ts]
    assert len(edits) == 1 and 'reads well' in json.dumps(edits[0]) and len(fresh_bot.messages) == posted


def test_an_edit_slack_refuses_is_retried_in_place_never_posted_again(case, fresh_bot, monkeypatch):
    say(fresh_bot, case, '60.5', 'U_SALAH', 'its 1 MW')
    copy_ts = case['mirror']['copies']['60.5']['copy']
    posted = len(fresh_bot.messages)

    real, limited = fresh_bot.chat_update, [True]

    def busy(**kw):
        if limited[0]:
            raise RuntimeError("The request to the Slack API failed. {'ok': False, 'error': 'ratelimited'}")
        return real(**kw)

    monkeypatch.setattr(fresh_bot, 'chat_update', busy)
    for n in range(5):
        _stream(fresh_bot, '60.5', f'its {n + 2} MW')
    assert len(fresh_bot.messages) == posted  # five refused edits, not five new copies
    limited[0] = False
    mirror.sync(case)
    assert 'its 6 MW' in json.dumps([u for u in fresh_bot.updates if u['ts'] == copy_ts][-1])
    assert len(fresh_bot.messages) == posted


def test_a_copy_that_is_gone_is_posted_again_once(case, fresh_bot, monkeypatch):
    say(fresh_bot, case, '60.5', 'U_SALAH', 'its 1 MW')
    posted = len(fresh_bot.messages)

    def gone(**kw):
        raise RuntimeError("{'ok': False, 'error': 'message_not_found'}")

    monkeypatch.setattr(fresh_bot, 'chat_update', gone)
    _stream(fresh_bot, '60.5', 'its 2 MW')
    mirror.sync(case)
    assert len(fresh_bot.messages) == posted + 1 and 'its 2 MW' in json.dumps(fresh_bot.messages[-1])


def test_a_runaway_thread_is_held_instead_of_flooding_the_owner(case, fresh_bot, monkeypatch):
    monkeypatch.setattr(mirror, 'RUNAWAY_POSTS', 3)
    posted = len(fresh_bot.messages)
    for n in range(6):
        fresh_bot.threads[(SALAH_DM, '60.1')].append({'ts': f'70.{n + 1}', 'user': 'U_SALAH', 'text': f'msg {n}'})
    mirror.sync(case)
    mirror.sync(case)
    assert len(fresh_bot.messages) - posted <= 3
    held = [c for c in case['mirror']['copies'].values() if c['state'] == 'failed']
    assert held and 'held' in held[0]['note']


def test_a_case_can_be_copied_again_under_a_new_head_from_the_first_message(case, fresh_bot):
    say(fresh_bot, case, '60.5', 'U_SALAH', 'its 1 MW')
    old = case['case']['copy']['ts']
    before = len(fresh_bot.messages)
    assert cases.rebuild_copy(case)
    new = case['case']['copy']
    assert new['ts'] != old and new['md'] and fresh_bot.messages[before]['channel'] == new['ch']
    copied = [m for m in fresh_bot.messages[before + 1 :] if m.get('thread_ts') == new['ts']]
    said = json.dumps(copied)
    assert 'trees offset' in said and 'its 1 MW' in said  # the whole thread again, in order, into the new thread
    assert set(case['mirror']['copies']) >= {'60.1', '60.5'}


def test_the_hub_gets_the_whole_thread_as_it_stands_edits_and_deletions_too(case, fresh_bot):
    say(fresh_bot, case, '60.5', 'U_SALAH', 'its 1 MW')
    say(fresh_bot, case, '60.6', 'U_ALI', 'looks right to me')
    rows = {r['data']['ts']: r for r in hub_lines(case)}
    assert rows['60.1']['data']['who'] == 'Salah' and rows['60.1']['data']['kind'] == 'person'
    assert rows['60.6']['data']['text'] == 'looks right to me' and rows['60.6']['data']['app'] == 'slack'
    assert rows['60.1']['data']['avatar'] == 'https://img/U_SALAH.png'
    msg = next(m for m in fresh_bot.threads[(SALAH_DM, '60.1')] if m['ts'] == '60.5')
    msg.update(text='its 2 MW', edited={'user': 'U_SALAH', 'ts': '61.0'})
    mirror.sync(case)
    rows = {r['data']['ts']: r for r in hub_lines(case)}
    assert (rows['60.5']['data']['text'], rows['60.5']['data']['state']) == ('its 2 MW', 'edited')


def hub_lines(task):
    """The thread rows the hub reads for this case, from the companion's database."""

    with config.COMP.session() as s:
        return [
            {'data': r.data, 'at': r.at}
            for r in s.scalars(select(ThreadLine).where(ThreadLine.task == state.key_of(task)))
        ]


def test_a_long_case_gets_a_summary_on_its_head_and_card(case, fresh_bot, monkeypatch):
    asked = []
    monkeypatch.setattr(
        t3,
        'triage',
        lambda prompt: (
            asked.append(prompt) or {'ok': True, 'result': '- Salah asked about trees\n- Nothing waits on you'}
        ),
    )
    monkeypatch.setattr(summary, 'SUMMARY_AT', 4)
    for n in range(4):
        fresh_bot.threads[(SALAH_DM, '60.1')].append({'ts': f'70.{n + 1}', 'user': 'U_SALAH', 'text': f'and {n}?'})
    mirror.sync(case)
    assert asked and 'Salah (' in asked[0] and 'and 3?' in asked[0]
    assert case['summary']['text'].startswith('- Salah asked') and case['summary']['count'] >= 4
    head = [u for u in fresh_bot.updates if u['ts'] == case['case']['copy']['ts']][-1]
    assert 'So far' in json.dumps(head) and 'Nothing waits on you' in json.dumps(head)
    assert publish.card(state.key_of(case), case)['summary'].startswith('- Salah asked')
    mirror.sync(case)
    assert len(asked) == 2  # the summary and the title; written again only after SUMMARY_EVERY new messages
    assert case['headline']  # the case's own title, from its opening


def test_copying_again_deletes_the_old_copy_thread_and_reports_progress(case, fresh_bot):
    say(fresh_bot, case, '60.5', 'U_SALAH', 'its 1 MW')
    ch, old = case['case']['copy']['ch'], case['case']['copy']['ts']
    mine = {m['ts'] for m in fresh_bot.threads[(ch, old)] if m.get('bot_id')} - {old}
    assert mine
    assert cases.rebuild_copy(case)
    assert fresh_bot.deleted[-1] == old and mine <= set(fresh_bot.deleted)  # every copy it posted there, then the head
    assert 'clearing' not in case['mirror']
    card = publish.card(state.key_of(case), case)
    done, total = card['copied'].split('/')
    assert done == total and int(total) >= 2 and card['clearing'] == ''


def test_deleting_an_old_copy_resumes_after_a_restart_and_counts_as_it_goes(case, fresh_bot):
    say(fresh_bot, case, '60.5', 'U_SALAH', 'its 1 MW')
    ch, head = case['case']['copy']['ch'], case['case']['copy']['ts']
    left = {m['ts'] for m in fresh_bot.threads[(ch, head)] if m.get('bot_id')} - {head}
    case['mirror']['clearing'] = {'ch': ch, 'heads': [head], 'done': 2, 'total': len(left) + 3}  # a restart stopped it
    mirror.sweep()
    assert left <= set(fresh_bot.deleted) and fresh_bot.deleted[-1] == head
    assert 'clearing' not in case['mirror']


def test_your_private_thread_is_kept_in_the_case_and_an_old_one_thread_case_is_not_copied_in(case, fresh_bot):
    ch, ts = case['case']['private']['ch'], case['case']['private']['ts']
    fresh_bot.threads.setdefault((ch, ts), []).append({'ts': '90.1', 'user': 'U_OWNER', 'text': 'keep it short'})
    mirror.sync(case)
    private = [r for r in hub_lines(case) if r['data']['side'] == 'private']
    assert [r['data']['text'] for r in private if r['data']['ts'] == '90.1'] == ['keep it short']
    assert all(r['data']['side'] == 'thread' for r in hub_lines(case) if r['data']['ts'].startswith('60.'))
    # a case from before the two threads: its one DM thread mixes copies and private talk, so none of it is copied in
    case['case']['private'] = dict(case['case']['copy'])
    assert mirror._private_thread(case) is None


def test_copying_an_old_one_thread_case_again_keeps_it_one_thread_and_keeps_nothing_private(case, fresh_bot):
    case['case']['private'] = dict(case['case']['copy'])  # from before the two threads: one thread for both
    mirror.sync(case)
    assert cases.rebuild_copy(case)
    assert case['case']['private']['ts'] == case['case']['copy']['ts']  # still one thread, the new one
    assert not [r for r in hub_lines(case) if r['data']['side'] == 'private']


def test_slack_rich_text_reads_as_markdown_whole_not_its_preview(fresh_bot):
    from bot import slack_mirror  # noqa: PLC0415  (Slack-only module)

    block = {'type': 'rich_text', 'elements': [
        {'type': 'rich_text_section', 'elements': [
            {'type': 'text', 'text': "QA is done on Client Pulse. Here's where it stands:"}, {'type': 'text', 'text': '\n\n'},
            {'type': 'text', 'text': "What's already good", 'style': {'italic': True}}]},
        {'type': 'rich_text_list', 'style': 'bullet', 'elements': [
            {'type': 'rich_text_section', 'elements': [{'type': 'text', 'text': 'Brand '},
                                                       {'type': 'text', 'text': 'colors ', 'style': {'bold': True}},
                                                       {'type': 'emoji', 'name': 'white_check_mark'}]}]},
        {'type': 'rich_text_list', 'style': 'ordered', 'elements': [
            {'type': 'rich_text_section', 'elements': [{'type': 'link', 'url': 'https://p.io', 'text': 'pulse'},
                                                       {'type': 'text', 'text': ' for '},
                                                       {'type': 'user', 'user_id': 'U_SALAH'}]}]},
        {'type': 'rich_text_preformatted', 'elements': [{'type': 'text', 'text': 'x = 1'}]},
    ]}  # fmt: skip
    text, markup = slack_mirror.content({'text': 'QA is done on Client Pulse.', 'blocks': [block]})
    assert markup == 'markdown'
    assert text == (
        "QA is done on Client Pulse. Here's where it stands:\n\n_What's already good_\n\n"
        '- Brand **colors** :white_check_mark:\n\n1. [pulse](https://p.io) for @Salah\n\n```\nx = 1\n```'
    )


def test_slack_status_line_and_its_note_saying_the_same_show_once(fresh_bot):
    from bot import slack_mirror  # noqa: PLC0415  (Slack-only module)

    status = {'text': ':seedling: Picked this up…', 'blocks': [
        {'type': 'section', 'text': {'type': 'mrkdwn', 'text': ':seedling: Picked this up…'}},
        {'type': 'context', 'elements': [{'type': 'mrkdwn', 'text': 'Picked this up · worked 16 min · replied ↓'}]},
    ]}  # fmt: skip
    assert slack_mirror.content(status) == ('_Picked this up · worked 16 min · replied ↓_', 'slack')
    other = {'text': 'Done.', 'blocks': [
        {'type': 'section', 'text': {'type': 'mrkdwn', 'text': 'Done.'}},
        {'type': 'context', 'elements': [{'type': 'mrkdwn', 'text': 'took 3 min'}]},
    ]}  # fmt: skip
    assert slack_mirror.content(other) == ('Done.\n\n_took 3 min_', 'slack')
