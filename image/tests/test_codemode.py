import json
import tomllib

import codemode
import connectors
import page
import pytest
from conftest import load_script

agent_config = load_script('agent-config')


@pytest.fixture(autouse=True)
def home(tmp_path, monkeypatch):
    monkeypatch.setattr(connectors, 'HOME', str(tmp_path))
    for module, name, path in (
        (connectors, 'STORE', 'mcp.json'),
        (connectors, 'MCP_AUTH', '.mcp-auth'),
        (codemode, 'SETTINGS', '.config/agent/settings.json'),
        (codemode, 'CONFIG', '.config/agent/pctx.json'),
        (codemode, 'CODEX', '.codex/config.toml'),
    ):
        monkeypatch.setattr(module, name, str(tmp_path / path))
    monkeypatch.setattr(connectors, 'run', lambda cmd, timeout=20: (0, ''))
    ran = []
    monkeypatch.setattr(codemode, 'run', lambda cmd, timeout=20: ran.append(cmd) or (0, ''))
    (tmp_path / '.codex').mkdir()
    return tmp_path, ran


def codex(home):
    return tomllib.loads((home / '.codex' / 'config.toml').read_text())


def test_off_by_default_and_the_page_switch_turns_it_on(home):
    assert codemode.on() is False
    assert page.act({'action': 'code-mode', 'on': True}) == ''
    assert codemode.on() is True


def test_turning_it_on_registers_code_with_both_clis_and_rewrites_the_notes(home):
    tmp, ran = home
    (tmp / '.codex' / 'config.toml').write_text('model = "gpt"\n')
    assert codemode.turn(True) == ''
    assert codemode.on() is True
    assert codex(tmp)['mcp_servers']['code']['args'][-1] == 'serve' and codex(tmp)['model'] == 'gpt'
    assert any(c.startswith('claude mcp add-json code ') for c in ran)
    assert any(c.startswith('agent-config notes ') for c in ran)


def test_turning_it_off_removes_code_from_both_clis_and_keeps_the_connectors(home):
    tmp, ran = home
    connectors.add_shared('linear', connectors.CATALOG['linear']['url'])
    codemode.turn(True)
    codemode.turn(True)  # once, however often it is turned on
    assert (tmp / '.codex' / 'config.toml').read_text().count('[mcp_servers.code]') == 1
    ran.clear()
    codemode.turn(False)
    config = codex(tmp)
    assert 'code' not in config['mcp_servers'] and 'linear' in config['mcp_servers']
    assert 'claude mcp remove code -s user' in ran and not any('add-json' in c for c in ran)


def test_pctx_fronts_only_the_connectors_that_can_answer(home, monkeypatch):
    connectors.add_shared('linear', connectors.CATALOG['linear']['url'])
    connectors.add_shared('my-tracker', 'https://mcp.example.com/mcp')
    connectors.register_token('github', connectors.GITHUB_MCP, 'Bearer t0k', '@me')
    monkeypatch.setattr(connectors, 'signed_in', lambda name: name == 'my-tracker')
    servers = codemode.pctx_config()['servers']
    assert servers == [
        {
            'name': 'github',
            'url': connectors.GITHUB_MCP,
            'auth': {'type': 'headers', 'headers': {'Authorization': 'Bearer t0k'}},
        },
        {'name': 'my_tracker', 'command': connectors.MCP_REMOTE, 'args': ['https://mcp.example.com/mcp']},
    ]


def test_serve_starts_pctx_only_while_code_mode_is_on(home, monkeypatch):
    tmp, _ = home
    started = []
    monkeypatch.setattr(codemode.os, 'execv', lambda path, args: started.append(args))
    with pytest.raises(SystemExit):
        codemode.serve()
    assert not started and not (tmp / '.config' / 'agent' / 'pctx.json').exists()
    codemode.turn(True)
    codemode.serve()
    config = tmp / '.config' / 'agent' / 'pctx.json'
    assert started == [[codemode.PCTX, '--config', str(config), 'code-mode', 'start', '--stdio', '--no-banner']]
    assert config.stat().st_mode & 0o777 == 0o600 and json.loads(config.read_text())['name'] == 'code'


def test_code_is_no_connector_name():
    assert connectors.add_custom('code', 'https://mcp.example.com/mcp').startswith('Name:')


def test_the_notes_tell_when_to_use_it_only_while_it_is_on(home, monkeypatch):
    tmp, _ = home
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
