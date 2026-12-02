import json
import os
import sys
from typing import get_args

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'base'))
import run

from tables import RunnerStatus


@pytest.fixture
def launcher(tmp_path, monkeypatch):
    for d in ('app', 'data', 'files', 'secrets'):
        (tmp_path / d).mkdir()
    monkeypatch.setattr(run, 'APP', str(tmp_path / 'app'))
    monkeypatch.setattr(run, 'DATA', str(tmp_path / 'data'))
    monkeypatch.setattr(run, 'SECRETS', str(tmp_path / 'secrets'))
    monkeypatch.setattr(run, 'OWN', str(tmp_path / 'files' / 'helper'))
    monkeypatch.setattr(run, 'VENV', str(tmp_path / 'data' / 'venv'))
    monkeypatch.setattr(run.log, 'handlers', [])
    monkeypatch.setattr(run, 'APP_IDS', ['slack'])
    return tmp_path


def test_without_slack_secrets_it_says_not_configured_and_exits_cleanly(launcher):
    (launcher / 'secrets' / 'owner.txt').write_text('U1')
    (launcher / 'secrets' / 'bot-token.txt').write_text('  ')
    assert run.main() == 0
    status = json.loads((launcher / 'files' / 'helper' / 'status.json').read_text())
    assert status['state'] == 'not configured'
    assert 'bot-token.txt' in status['error'] and 'app-token.txt' in status['error']
    assert 'owner.txt' not in status['error']
    assert 'not configured' in (launcher / 'files' / 'helper' / 'logs' / 'companion.log').read_text()


def test_telegram_needs_no_app_token(launcher, monkeypatch):
    monkeypatch.setattr(run, 'APP_IDS', ['telegram'])
    (launcher / 'secrets' / 'telegram-owner.txt').write_text('123456789')
    (launcher / 'secrets' / 'telegram-bot-token.txt').write_text('123456:ABC-example')
    assert run.missing_secrets() == ['agent-key.txt']
    assert run.main() == 0
    status = json.loads((launcher / 'files' / 'helper' / 'status.json').read_text())
    assert status['state'] == 'not configured' and status['error'].endswith(
        'missing agent-key.txt (add them on the hub, then restart)'
    )
    (launcher / 'secrets' / 'agent-key.txt').write_text('k')
    assert run.missing_secrets() == []
    monkeypatch.setattr(run, 'APP_IDS', ['telegram', 'slack'])  # each app's own secrets
    assert run.missing_secrets() == ['owner.txt', 'bot-token.txt', 'app-token.txt']


def test_an_app_missing_its_secrets_waits_while_the_others_start(launcher, monkeypatch):
    monkeypatch.setattr(run, 'APP_IDS', ['slack', 'telegram'])
    for name in ('owner.txt', 'bot-token.txt', 'app-token.txt', 'agent-key.txt'):
        (launcher / 'secrets' / name).write_text('x')
    started = {}

    class Proc:
        stdout = iter(['hello\n'])

        def __init__(self, cmd, env, **kw):
            started.update(env)

        def wait(self):
            return 0

    monkeypatch.setattr(run.subprocess, 'Popen', Proc)
    assert run.ready_apps() == ['slack']
    assert run.main() == 0
    assert started['COMPANION_APPS'] == 'slack' and started['COMPANION_NEEDS_SETUP'] == 'telegram'
    status = json.loads((launcher / 'files' / 'helper' / 'status.json').read_text())
    assert status['state'] == 'stopped' and status['waiting'] == ['telegram']
    log = (launcher / 'files' / 'helper' / 'logs' / 'companion.log').read_text()
    assert 'waiting for setup: telegram (missing telegram-owner.txt, telegram-bot-token.txt)' in log


def test_without_any_ready_app_it_is_not_configured_as_before(launcher, monkeypatch):
    monkeypatch.setattr(run, 'APP_IDS', ['slack', 'telegram'])
    (launcher / 'secrets' / 'owner.txt').write_text('U1')
    (launcher / 'secrets' / 'agent-key.txt').write_text('k')
    assert run.ready_apps() == []
    assert run.main() == 0
    status = json.loads((launcher / 'files' / 'helper' / 'status.json').read_text())
    assert status['state'] == 'not configured'
    assert status['error'] == (
        'not configured: missing bot-token.txt, app-token.txt, telegram-owner.txt, telegram-bot-token.txt'
        ' (add them on the hub, then restart)'
    )


def test_version_is_the_checkouts_commit(launcher):
    git = launcher / 'app' / '.git'
    (git / 'refs' / 'heads').mkdir(parents=True)
    (git / 'HEAD').write_text('ref: refs/heads/main\n')
    assert run.version() == ''
    (git / 'packed-refs').write_text('# pack-refs\n0123456789abcdef0123 refs/heads/main\n')
    assert run.version() == '0123456789ab'
    (git / 'refs' / 'heads' / 'main').write_text('fedcba9876543210fedc\n')
    assert run.version() == 'fedcba987654'


def test_unchanged_requirements_run_on_the_image_python(launcher, monkeypatch):
    req = launcher / 'app' / 'requirements.txt'
    req.write_text('slack_bolt==1.29.0\n')
    base = launcher / 'base.sha256'
    base.write_text(run.sha256(str(req)))
    monkeypatch.setattr(run, 'BASE_HASH', str(base))
    assert run.python() == sys.executable


def test_a_failed_install_is_an_error_not_a_hot_loop(launcher, monkeypatch):
    (launcher / 'app' / 'requirements.txt').write_text('surely-not-a-real-package-xyz==0.0.1\n')
    base = launcher / 'base.sha256'
    base.write_text('something else')
    monkeypatch.setattr(run, 'BASE_HASH', str(base))
    for name in run.required():
        (launcher / 'secrets' / name).write_text('x')
    monkeypatch.setattr(
        run.subprocess, 'run', lambda cmd, **kw: type('R', (), {'returncode': 1, 'stdout': '', 'stderr': 'nope'})
    )
    assert run.main() == 1
    status = json.loads((launcher / 'files' / 'helper' / 'status.json').read_text())
    assert status['state'] == 'failed' and 'requirements.txt' in status['error']


def test_status_json_has_the_keys_the_contract_names(launcher):
    (launcher / 'secrets' / 'owner.txt').write_text('U1')
    run.main()
    status = json.loads((launcher / 'files' / 'helper' / 'status.json').read_text())
    assert set(status) == set(RunnerStatus.__annotations__)
    assert status['state'] in get_args(RunnerStatus.__annotations__['state'])
