import tomllib

import codemode
import codeservice
import connectors
import page
import pytest
from conftest import load_script

agent_config = load_script('agent-config')


class Supervisor:
    """supervisorctl as the tests see it: which services run, and what was asked."""

    def __init__(self):
        self.running, self.asked = False, []

    def __call__(self, cmd, **kwargs):
        verb = cmd[-2]
        self.asked.append(verb)
        if verb in ('start', 'stop'):
            self.running = verb == 'start'
        return type('Done', (), {'stdout': 'code-mode RUNNING' if self.running else 'code-mode STOPPED'})()


@pytest.fixture(autouse=True)
def home(tmp_path, monkeypatch):
    monkeypatch.setattr(connectors, 'HOME', str(tmp_path))
    for module, name, path in (
        (connectors, 'STORE', 'mcp.json'),
        (connectors, 'MCP_AUTH', '.mcp-auth'),
        (codemode, 'SETTINGS', '.config/agent/settings.json'),
        (codemode, 'CODEX', '.codex/config.toml'),
    ):
        monkeypatch.setattr(module, name, str(tmp_path / path))
    monkeypatch.setattr(connectors, 'run', lambda cmd, timeout=20: (0, ''))
    ran = []
    monkeypatch.setattr(codemode, 'run', lambda cmd, timeout=20: ran.append(cmd) or (0, ''))
    supervisor = Supervisor()
    monkeypatch.setattr(codemode.subprocess, 'run', supervisor)
    (tmp_path / '.codex').mkdir()
    return tmp_path, ran, supervisor


def codex(home):
    return tomllib.loads((home / '.codex' / 'config.toml').read_text())


def test_off_by_default_and_the_page_switch_turns_it_on(home):
    assert codemode.on() is False
    assert page.act({'action': 'code-mode', 'on': True}) == ''
    assert codemode.on() is True


def test_turning_it_on_starts_the_service_and_points_both_clis_at_it(home):
    tmp, ran, supervisor = home
    (tmp / '.codex' / 'config.toml').write_text('model = "gpt"\n')
    assert codemode.turn(True) == ''
    assert supervisor.running
    assert codex(tmp)['mcp_servers']['code'] == {'url': codeservice.URL} and codex(tmp)['model'] == 'gpt'
    assert any(c.startswith('claude mcp add-json code ') and codeservice.URL in c for c in ran)
    assert any(c.startswith('agent-config notes ') for c in ran)


def test_turning_it_off_stops_the_service_and_removes_code_but_keeps_the_connectors(home):
    tmp, ran, supervisor = home
    connectors.add_shared('linear', connectors.CATALOG['linear']['url'])
    codemode.turn(True)
    codemode.turn(True)  # once, however often it is turned on
    assert (tmp / '.codex' / 'config.toml').read_text().count('[mcp_servers.code]') == 1
    ran.clear()
    codemode.turn(False)
    config = codex(tmp)
    assert not supervisor.running
    assert 'code' not in config['mcp_servers'] and 'linear' in config['mcp_servers']
    assert 'claude mcp remove code -s user' in ran and not any('add-json' in c for c in ran)


def test_the_service_follows_the_setting_at_start(home):
    _, _, supervisor = home
    supervisor.running = True  # left running, e.g. by a setting changed by hand
    codemode.supervise()
    assert not supervisor.running
    codemode.supervise()
    assert supervisor.asked.count('stop') == 1  # nothing to do the second time


def test_serve_runs_the_service_only_while_code_mode_is_on(home, monkeypatch):
    served = []
    monkeypatch.setattr(codeservice, 'serve', lambda: served.append(1))
    with pytest.raises(SystemExit):
        codemode.serve()
    assert not served
    codemode.turn(True)
    codemode.serve()
    assert served == [1]


def test_code_is_no_connector_name():
    assert connectors.add_custom('code', 'https://mcp.example.com/mcp').startswith('Name:')


def test_the_notes_tell_when_to_use_it_only_while_it_is_on(home, monkeypatch):
    tmp, _, _ = home
    instructions = tmp / 'instructions.md'
    instructions.write_text('top\n<!-- code-mode -->\nUse the code tool\n<!-- /code-mode -->\nend\n')
    monkeypatch.setattr(agent_config, 'INSTRUCTIONS', str(instructions))
    notes = tmp / '.config' / 'agent' / 'environment.md'
    agent_config.write_notes('example', str(tmp))
    assert 'code tool' not in notes.read_text()
    monkeypatch.setattr(codemode, 'SETTINGS', str(tmp / agent_config.SETTINGS))  # the path agent-config reads
    codemode.turn(True)
    agent_config.write_notes('example', str(tmp))
    assert notes.read_text() == 'top\nUse the code tool\nend\n'
    codemode.turn(False)
    agent_config.write_notes('example', str(tmp))
    assert 'code tool' not in notes.read_text()
