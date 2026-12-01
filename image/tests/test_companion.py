import io
import json
import os
import stat
import threading
import time
import urllib.parse

import pytest
from conftest import load_script

companion = load_script('companion')


@pytest.fixture
def home(tmp_path, monkeypatch):
    for attr, sub in (('REQUESTS', 'requests'), ('RESULTS', 'results'), ('STATE', 'state'), ('CODE', 'code')):
        monkeypatch.setattr(companion, attr, str(tmp_path / sub))
    monkeypatch.setattr(companion, 'LIVE', str(tmp_path / 'companions.json'))
    # generous: a busy CI box can starve the fake watcher thread
    monkeypatch.setattr(companion, 'WAIT_S', 15)
    monkeypatch.setattr(companion, 'CREATE_WAIT_S', 15)
    monkeypatch.setenv('AGENTLAB_COMPANIONS', 'helper, bad/name,other')
    (tmp_path / 'results').mkdir()
    return tmp_path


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


def test_names_come_from_the_live_list_else_the_env(home):
    assert companion.names() == ['helper', 'other']
    (home / 'companions.json').write_text(json.dumps([{'name': 'scout'}, 'helper']))
    assert companion.names() == ['scout', 'helper']
    with pytest.raises(SystemExit):
        companion.known('../etc')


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


def test_secrets_are_checked_against_the_companions_app(home, monkeypatch):
    (home / 'companions.json').write_text(
        json.dumps([{'name': 'helper', 'app': 'slack'}, {'name': 'tg', 'app': 'telegram'}])
    )
    assert companion.app_of('tg') == 'telegram' and companion.app_of('helper') == 'slack'
    seen = {}
    monkeypatch.setattr('sys.stdin', io.StringIO('123456:ABC-example\n'))
    watcher(home, 'secret~companion~tg', {'ok': True}, seen)
    companion.cmd_secret('tg', 'bot-token.txt')
    assert seen['payload'] == {'key': 'bot-token.txt', 'value': '123456:ABC-example'}
    for key in ('app-token.txt', 'user-token.txt'):
        monkeypatch.setattr('sys.stdin', io.StringIO('x'))
        with pytest.raises(SystemExit, match='not a telegram companion secret'):
            companion.cmd_secret('tg', key)
    assert not (home / 'requests' / 'secret~companion~tg').exists()


def test_a_list_written_by_an_older_agentctl_says_kind(home):
    (home / 'companions.json').write_text(
        json.dumps([{'name': 'helper', 'kind': 'slack'}, {'name': 'tg', 'kind': 'telegram'}, {'name': 'bare'}])
    )
    assert [companion.app_of(n) for n in ('helper', 'tg', 'bare')] == ['slack', 'telegram', 'slack']


def test_a_slack_and_a_telegram_companion_side_by_side(home, monkeypatch, capsys):
    (home / 'companions.json').write_text(
        json.dumps([{'name': 'helper', 'app': 'slack'}, {'name': 'tg', 'app': 'telegram'}])
    )
    companion.main(['list'])
    listed = capsys.readouterr().out
    assert 'helper' in listed and 'tg' in listed
    # each one's secrets are checked against its own app, and go to its own request
    seen_tg, seen_slack = {}, {}
    watcher(home, 'secret~companion~tg', {'ok': True}, seen_tg)
    watcher(home, 'secret~companion~helper', {'ok': True}, seen_slack)
    monkeypatch.setattr('sys.stdin', io.StringIO('123456:ABC-example\n'))
    companion.main(['secret', 'tg', 'bot-token.txt'])
    monkeypatch.setattr('sys.stdin', io.StringIO('xapp-1\n'))
    companion.main(['secret', 'helper', 'app-token.txt'])
    assert seen_tg['payload'] == {'key': 'bot-token.txt', 'value': '123456:ABC-example'}
    assert seen_slack['payload'] == {'key': 'app-token.txt', 'value': 'xapp-1'}
    monkeypatch.setattr('sys.stdin', io.StringIO('x'))
    with pytest.raises(SystemExit, match='not a telegram companion secret'):
        companion.main(['secret', 'tg', 'app-token.txt'])
    assert 'user-token.txt' in companion.SECRETS['slack'] and 'user-token.txt' not in companion.SECRETS['telegram']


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
    companion.cmd_create('scout', 'Scout Bot', 'slack')
    assert seen['payload'] == {'display_name': 'Scout Bot', 'app': 'slack'}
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
    (home / 'companions.json').write_text('[{"name": "helper", "app": "telegram"}]')
    with pytest.raises(SystemExit, match='telegram companion'):
        companion.main(['manifest', 'helper'])


def test_create_a_telegram_companion_prints_the_botfather_steps(home, capsys):
    seen = {}
    watcher(home, 'create~companion~tg', {'ok': True}, seen)
    companion.cmd_create('tg', 'Tg Bot', 'telegram')
    assert seen['payload'] == {'display_name': 'Tg Bot', 'app': 'telegram'}
    out = capsys.readouterr().out
    assert '@BotFather' in out and '/newbot' in out and '"Tg Bot"' in out and '/start' in out
    assert companion.SLACK_NEW_APP not in out


def test_create_refuses_bad_or_taken_names(home):
    for name, app in (('Bad Name', 'slack'), ('helper', 'slack'), ('fresh', 'irc')):
        with pytest.raises(SystemExit):
            companion.cmd_create(name, '', app)


def test_create_takes_app_and_still_the_old_kind_flag():
    assert companion.create_args([]) == ('', 'slack')
    assert companion.create_args(['--app', 'telegram', '--display-name', 'T']) == ('T', 'telegram')
    assert companion.create_args(['--kind', 'telegram']) == ('', 'telegram')
    with pytest.raises(SystemExit):
        companion.create_args(['--chat', 'telegram'])


def test_status_line(home):
    (home / 'state' / 'helper').mkdir(parents=True)
    (home / 'state' / 'helper' / 'status.json').write_text(json.dumps({'heartbeat': time.time() - 30, 'error': 'boom'}))
    line = companion.one_line('helper')
    assert line.startswith('helper: running · heartbeat 30 s ago') and 'last error: boom' in line
    assert 'no status yet' in companion.one_line('other')
