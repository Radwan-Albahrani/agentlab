"""What the accounts page writes keeps its bytes, and a secret is never readable by others, not even while written."""

import json
import os
import stat

import connectors
import envfile
import pool
import pytest
import resumer


@pytest.fixture
def modes(monkeypatch):
    """The mode of every file renamed into place, as it was renamed."""
    seen = []
    real = os.replace

    def replace(src, dst, **kw):
        seen.append((os.path.basename(dst), stat.S_IMODE(os.stat(src).st_mode)))
        real(src, dst, **kw)

    monkeypatch.setattr(os, 'replace', replace)
    return seen


def mode(path):
    return stat.S_IMODE(os.stat(path).st_mode)


def test_connectors_are_kept_private_and_indented(tmp_path, monkeypatch, modes):
    monkeypatch.setattr(connectors, 'STORE', str(tmp_path / 'agent' / 'mcp.json'))
    monkeypatch.setattr(connectors, 'write_codex_block', lambda d: None)
    d = {'linear': {'url': 'https://mcp.linear.app/mcp', 'header': 'Bearer é'}}
    connectors.save(d)
    assert (tmp_path / 'agent' / 'mcp.json').read_text() == json.dumps(d, indent=1)
    assert mode(connectors.STORE) == 0o600 and modes == [('mcp.json', 0o600)]
    assert connectors.load() == d


def test_the_env_file_is_private(tmp_path, monkeypatch, modes):
    monkeypatch.setattr(envfile, 'ENV_FILE', str(tmp_path / 'env'))
    envfile.save({'B': "it's", 'A': '1'})
    assert (tmp_path / 'env').read_text() == (
        '# Managed by the Accounts page. One variable per line; values are single-quoted.\n'
        "export A='1'\nexport B='it'\\''s'\n"
    )
    assert mode(envfile.ENV_FILE) == 0o600 and modes == [('env', 0o600)]


def test_pool_and_resumer_files_keep_their_format(tmp_path, monkeypatch):
    path = str(tmp_path / 'x' / 'settings.json')
    pool._write_json(path, {'b': 1, 'a': [1]})
    assert (tmp_path / 'x' / 'settings.json').read_text() == '{\n  "b": 1,\n  "a": [\n    1\n  ]\n}\n'
    assert os.listdir(tmp_path / 'x') == ['settings.json']
    monkeypatch.setattr(resumer, 'NUDGES', str(tmp_path / 'state' / 'nudges.json'))
    resumer._save({'r1': {'state': 'sent'}})
    assert (tmp_path / 'state' / 'nudges.json').read_text() == '{"r1": {"state": "sent"}}'
    assert os.listdir(tmp_path / 'state') == ['nudges.json']
