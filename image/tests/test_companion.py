import io
import json
import os
import stat
import threading
import time
import urllib.parse

import docket
import docketapi
import pytest
from conftest import IMAGE, load_script

companion = load_script('companion')


@pytest.fixture
def home(tmp_path, monkeypatch):
    for attr, sub in (('REQUESTS', 'requests'), ('RESULTS', 'results'), ('STATE', 'state'), ('CODE', 'code')):
        monkeypatch.setattr(companion, attr, str(tmp_path / sub))
    monkeypatch.setattr(companion, 'LIVE', str(tmp_path / 'companions.json'))
    monkeypatch.setattr(companion, 'SECRETS_MAP', os.path.join(IMAGE, 'secrets-map.json'))  # the image's copy
    # generous: a busy CI box can starve the fake watcher thread
    monkeypatch.setattr(companion, 'WAIT_S', 15)
    monkeypatch.setattr(companion, 'CREATE_WAIT_S', 15)
    (tmp_path / 'companions.json').write_text(json.dumps(['helper', 'bad/name', 'other']))
    (tmp_path / 'results').mkdir()
    # the records: the Accounts app's own code on a board of the test's
    for attr, path in (('STATE', 'docket'), ('DB', 'docket/docket.db'), ('SETTINGS', 'docket.json'),
                       ('COMPANIONS', 'records.json'), ('OLD_PERSONAS', 'old.json'),
                       ('LIVE_COMPANIONS', 'companions.json')):  # fmt: skip
        monkeypatch.setattr(docket, attr, str(tmp_path / path))
    monkeypatch.setattr(companion, 'accounts', accounts)
    return tmp_path


def accounts(path, body=None):
    """The Accounts app as the command reaches it: docketapi's routes, an error exits like the real call."""
    if body is None:
        assert path == '/api/docket/mcp'
        return docketapi.mcp()
    status, out = docketapi.act(body)
    if status != 200:
        raise SystemExit(f'companion: {out["error"]}')
    return out


def watcher(home, base, answer, seen):
    def run():
        request = home / 'requests' / base
        while not request.exists():
            time.sleep(0.02)
        seen['mode'] = stat.S_IMODE(os.stat(request).st_mode)
        seen['payload'] = json.loads(request.read_text())
        request.unlink()
        tmp = home / 'results' / f'.{base}.tmp'
        tmp.write_text(json.dumps(answer))
        tmp.replace(home / 'results' / f'{base}.json')

    t = threading.Thread(target=run, daemon=True)
    t.start()
    return t


def test_names_come_from_the_live_list_and_none_without_it(home):
    assert companion.names() == ['helper', 'other']
    (home / 'companions.json').write_text(json.dumps([{'name': 'scout'}, 'helper']))
    assert companion.names() == ['scout', 'helper']
    with pytest.raises(SystemExit):
        companion.known('../etc')
    (home / 'companions.json').unlink()
    assert companion.names() == []


def test_restart_writes_the_request_and_prints_the_answer(home, capsys):
    seen = {}
    watcher(home, 'restart~companion~helper', {'ok': True, 'state': 'running'}, seen)
    companion.cmd_action('restart', 'helper')
    assert '"state": "running"' in capsys.readouterr().out and 'at' in seen['payload']


def test_a_failed_action_exits_nonzero_and_silence_times_out(home):
    (home / 'results' / 'stop~companion~helper.json').write_text('{"ok": false}')
    with pytest.raises(SystemExit):  # the stale result is removed first
        companion.cmd_action('stop', 'helper')
    assert (home / 'requests' / 'stop~companion~helper').exists()


def test_secret_comes_from_stdin_in_a_private_file_and_is_dropped_if_unanswered(home, monkeypatch):
    seen = {}
    monkeypatch.setattr('sys.stdin', io.StringIO('xoxb-example\n'))
    watcher(home, 'secret~companion~helper', {'ok': True, 'key': 'bot-token.txt'}, seen)
    companion.cmd_secret('helper', 'bot-token.txt')
    assert seen == {'mode': 0o600, 'payload': {'key': 'bot-token.txt', 'value': 'xoxb-example'}}
    monkeypatch.setattr('sys.stdin', io.StringIO('xapp-1'))
    with pytest.raises(SystemExit):
        companion.cmd_secret('helper', 'app-token.txt')
    assert not (home / 'requests' / 'secret~companion~helper').exists()
    with pytest.raises(SystemExit):
        companion.cmd_secret('helper', '../../etc/passwd')


def test_secrets_are_checked_against_the_companions_apps(home, monkeypatch):
    (home / 'companions.json').write_text(
        json.dumps(
            [
                {'name': 'helper', 'apps': ['slack']},
                {'name': 'tg', 'apps': ['telegram']},
                {'name': 'both', 'apps': ['telegram', 'slack']},
                {'name': 'bare'},
            ]
        )
    )
    assert [companion.apps_of(n) for n in ('helper', 'tg', 'both', 'bare')] == [
        ['slack'],
        ['telegram'],
        ['telegram', 'slack'],
        ['slack'],
    ]
    seen = {}
    monkeypatch.setattr('sys.stdin', io.StringIO('123456:ABC-example\n'))
    watcher(home, 'secret~companion~tg', {'ok': True}, seen)
    companion.cmd_secret('tg', 'telegram-bot-token.txt')
    assert seen['payload'] == {'key': 'telegram-bot-token.txt', 'value': '123456:ABC-example'}
    for key in ('app-token.txt', 'user-token.txt', 'bot-token.txt'):
        monkeypatch.setattr('sys.stdin', io.StringIO('x'))
        with pytest.raises(SystemExit, match='not a secret of tg on telegram'):
            companion.cmd_secret('tg', key)
    assert not (home / 'requests' / 'secret~companion~tg').exists()
    # each app's own secrets, app by app, then the shared ones
    slack = ['owner.txt', 'bot-token.txt', 'app-token.txt', 'user-token.txt']
    telegram = ['telegram-owner.txt', 'telegram-bot-token.txt']
    shared = ['github-app-id.txt', 'github-app-key.pem', 'work-tools.md']
    assert companion.secrets_of(['slack']) == slack + shared
    assert companion.secrets_of(['telegram']) == telegram + shared
    assert companion.secrets_of(['telegram', 'slack']) == telegram + slack + shared
    assert companion.secrets_of(['telegram'], shared=False) == telegram


def test_a_slack_and_a_telegram_companion_side_by_side(home, monkeypatch, capsys):
    (home / 'companions.json').write_text(
        json.dumps([{'name': 'helper', 'apps': ['slack']}, {'name': 'tg', 'apps': ['telegram']}])
    )
    companion.main(['list'])
    listed = capsys.readouterr().out
    assert 'helper' in listed and 'tg' in listed
    # each one's secrets are checked against its own apps, and go to its own request
    seen_tg, seen_slack = {}, {}
    watcher(home, 'secret~companion~tg', {'ok': True}, seen_tg)
    watcher(home, 'secret~companion~helper', {'ok': True}, seen_slack)
    monkeypatch.setattr('sys.stdin', io.StringIO('123456:ABC-example\n'))
    companion.main(['secret', 'tg', 'telegram-bot-token.txt'])
    monkeypatch.setattr('sys.stdin', io.StringIO('xapp-1\n'))
    companion.main(['secret', 'helper', 'app-token.txt'])
    assert seen_tg['payload'] == {'key': 'telegram-bot-token.txt', 'value': '123456:ABC-example'}
    assert seen_slack['payload'] == {'key': 'app-token.txt', 'value': 'xapp-1'}
    monkeypatch.setattr('sys.stdin', io.StringIO('x'))
    with pytest.raises(SystemExit, match='not a secret of tg'):
        companion.main(['secret', 'tg', 'app-token.txt'])


def test_settings_are_sent_as_the_object_itself(home, tmp_path):
    seen = {}
    watcher(home, 'settings~companion~helper', {'ok': True}, seen)
    (tmp_path / 's.json').write_text('{"mode": "team"}')
    companion.cmd_settings('helper', f'@{tmp_path / "s.json"}')
    assert seen['payload'] == {'mode': 'team'}
    with pytest.raises(SystemExit):
        companion.cmd_settings('helper', '[1, 2]')


def test_create_prints_checkout_and_a_renamed_slack_manifest_link(home, capsys):
    code = home / 'code' / 'scout'
    code.mkdir(parents=True)
    (code / 'slack-manifest.yml').write_text(
        '# comment\ndisplay_information:\n  name: Companion\nfeatures:\n  bot_user:\n    display_name: Companion\n'
        'oauth_config:\n  scopes:\n    bot:\n      - chat:write\n'
    )
    seen = {}
    watcher(home, 'create~companion~scout', {'ok': True}, seen)
    companion.cmd_create('scout', 'Scout Bot', ['slack'])
    assert seen['payload'] == {'display_name': 'Scout Bot', 'apps': ['slack']}
    out = capsys.readouterr().out
    link = next(line for line in out.splitlines() if line.startswith(companion.SLACK_NEW_APP))
    manifest = urllib.parse.unquote(link[len(companion.SLACK_NEW_APP) :])
    assert '  name: "Scout Bot"' in manifest and '    display_name: "Scout Bot"' in manifest
    assert '# comment' not in manifest and '- chat:write' in manifest


def test_the_manifest_command_gives_the_link_and_the_yaml_to_paste(home, capsys):
    code = home / 'code' / 'helper'
    code.mkdir(parents=True)
    (code / 'slack-manifest.yml').write_text('display_information:\n  name: Companion\n')
    companion.main(['manifest', 'helper', '--display-name', 'Helper Bot'])
    out = capsys.readouterr().out
    assert any(line.startswith(companion.SLACK_NEW_APP) for line in out.splitlines())  # one click
    assert out.endswith('display_information:\n  name: "Helper Bot"\n')  # or paste this
    (home / 'companions.json').write_text('[{"name": "helper", "apps": ["telegram"]}]')
    with pytest.raises(SystemExit, match='not on Slack'):
        companion.main(['manifest', 'helper'])


def test_create_on_both_apps_prints_each_apps_steps(home, capsys):
    (home / 'code' / 'tg').mkdir(parents=True)
    (home / 'code' / 'tg' / 'slack-manifest.yml').write_text('display_information:\n  name: Companion\n')
    seen = {}
    watcher(home, 'create~companion~tg', {'ok': True}, seen)
    companion.cmd_create('tg', 'Tg Bot', ['telegram', 'slack'])
    assert seen['payload'] == {'display_name': 'Tg Bot', 'apps': ['telegram', 'slack']}
    out = capsys.readouterr().out
    assert '@BotFather' in out and '/newbot' in out and '"Tg Bot"' in out and '/start' in out
    assert 'telegram-bot-token.txt' in out and companion.SLACK_NEW_APP in out


def test_create_refuses_bad_or_taken_names_and_app_lists(home):
    for name, apps in (
        ('Bad Name', ['slack']),
        ('a' * 31, ['slack']),  # the host's rule: 2-30 characters
        ('x', ['slack']),
        ('helper', ['slack']),
        ('fresh', ['irc']),
        ('fresh', ['slack'] * 2),
    ):
        with pytest.raises(SystemExit):
            companion.cmd_create(name, '', apps)
    requests = home / 'requests'
    assert not requests.exists() or not os.listdir(requests)  # no request was written for a refused name


def test_connect_adds_an_app_and_prints_its_steps_and_disconnect_keeps_the_last(home, capsys):
    (home / 'companions.json').write_text('[{"name": "helper", "apps": ["slack"]}]')
    seen = {}
    watcher(home, 'connect~companion~helper', {'ok': True}, seen)
    companion.main(['connect', 'helper', 'telegram'])
    assert seen['payload'] == {'app': 'telegram'}
    out = capsys.readouterr().out
    assert '@BotFather' in out and 'telegram-owner.txt' in out and 'the app it came from' in out
    for argv in (['connect', 'helper', 'slack'], ['connect', 'helper', 'irc'], ['disconnect', 'helper', 'slack']):
        with pytest.raises(SystemExit):
            companion.main(argv)
    assert not (home / 'requests' / 'disconnect~companion~helper').exists()
    (home / 'companions.json').write_text('[{"name": "helper", "apps": ["slack", "telegram"]}]')
    seen = {}
    watcher(home, 'disconnect~companion~helper', {'ok': True}, seen)
    companion.main(['disconnect', 'helper', 'slack'])
    assert seen['payload'] == {'app': 'slack'}


def test_a_companion_without_apps_is_a_record_only_then_gets_a_bot_and_goes(home, capsys, tmp_path):
    (tmp_path / 'prompt.md').write_text('You look for what breaks.')
    companion.main(['create', 'qa', '--display-name', 'QA', '--role', 'Finds bugs', '--prompt', f'@{tmp_path}/prompt.md',
                    '--model', 'fast'])  # fmt: skip
    assert not (home / 'requests').exists() or not os.listdir(home / 'requests')  # no bot asked of the host
    p = docket.persona('qa')
    assert (p['name'], p['role'], p['prompt'], p['model']) == ('QA', 'Finds bugs', 'You look for what breaks.', 'fast')
    assert p['tools'] == list(docket.READ_TOOLS) and p['container'] == ''  # reads only, unless told
    assert 'Mention it on an issue as @qa' in capsys.readouterr().out
    companion.main(['edit', 'qa', '--tools', 'get_issue,comment', '--connectors', 'sentry'])
    assert (docket.persona('qa')['tools'], docket.persona('qa')['connectors']) == (['get_issue', 'comment'], ['sentry'])
    with pytest.raises(SystemExit, match='no tool merge'):
        companion.main(['edit', 'qa', '--tools', 'merge'])
    with pytest.raises(SystemExit, match='has no apps, so no bot'):
        companion.main(['restart', 'qa'])
    companion.main(['list'])
    assert '@qa (QA): no apps, T3 chats here · tools: get_issue, comment' in capsys.readouterr().out
    seen = {}
    watcher(home, 'create~companion~qa', {'ok': True}, seen)
    companion.main(['connect', 'qa', 'telegram'])  # its first app: the same record gets its bot
    assert seen['payload'] == {'display_name': 'QA', 'apps': ['telegram']}
    assert docket.persona('qa')['container'] == 'qa' and '@BotFather' in capsys.readouterr().out
    (home / 'companions.json').write_text(json.dumps(['helper', {'name': 'qa', 'apps': ['telegram']}]))
    assert docketapi.mcp()['companions'][0]['apps'] == ['telegram']
    seen = {}
    watcher(home, 'remove~companion~qa', {'ok': True}, seen)
    companion.main(['remove', 'qa'])
    assert docket.personas() == [] and 'Docket no longer asks it' in capsys.readouterr().out


def test_an_app_companion_gets_its_record_with_its_bot_and_an_old_bot_gets_one_by_edit(home, capsys):
    code = home / 'code' / 'scout'
    code.mkdir(parents=True)
    watcher(home, 'create~companion~scout', {'ok': True}, {})
    companion.main(['create', 'scout', '--app', 'slack', '--role', 'Scouts', '--tools', 'none'])
    assert (docket.persona('scout')['container'], docket.persona('scout')['tools']) == ('scout', [])
    companion.main(['edit', 'helper', '--role', 'Helps'])  # a bot from before records: its record is made
    assert (docket.persona('helper')['container'], docket.persona('helper')['role']) == ('helper', 'Helps')
    companion.main(['show', 'helper'])
    assert '@helper (Helper, Helps)' in capsys.readouterr().out
    with pytest.raises(SystemExit, match='already exists'):
        companion.main(['create', 'helper'])


def test_create_takes_one_app_flag_per_app():
    assert companion.create_args([]) == ('', [])  # no app: no bot
    got = companion.create_args(['--app', 'telegram', '--display-name', 'T', '--app', 'slack'])
    assert got == ('T', ['telegram', 'slack'])
    for argv in (['--kind', 'telegram'], ['--chat', 'telegram'], ['--app']):
        with pytest.raises(SystemExit):
            companion.create_args(argv)


def test_status_line(home):
    (home / 'state' / 'helper').mkdir(parents=True)
    (home / 'state' / 'helper' / 'status.json').write_text(json.dumps({'heartbeat': time.time() - 30, 'error': 'boom'}))
    line = companion.one_line('helper')
    assert line.startswith('helper: running · heartbeat 30 s ago') and 'last error: boom' in line
    assert 'no status yet' in companion.one_line('other')
