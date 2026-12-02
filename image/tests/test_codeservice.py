import json
import socket
import sys
import tempfile
import textwrap

import codeservice
import connectors
import pytest

# A connector: three tools only reading (one by its name, one marked so, one paged in later), three changing ones.
FAKE = textwrap.dedent("""
    import json, sys
    TOOLS = [
        {'name': 'list_issues', 'inputSchema': {'type': 'object'}},
        {'name': 'issue', 'annotations': {'readOnlyHint': True}, 'inputSchema': {'type': 'object'}},
        {'name': 'delete_issue', 'inputSchema': {'type': 'object'}},
        {'name': 'get_and_close', 'annotations': {'readOnlyHint': True}, 'inputSchema': {'type': 'object'}},
        {'name': 'get_flag', 'annotations': {'readOnlyHint': False}, 'inputSchema': {'type': 'object'}},
    ]
    LATER = [{'name': 'searchDocs', 'inputSchema': {'type': 'object'}}]
    for line in sys.stdin:
        msg = json.loads(line)
        if 'id' not in msg:
            continue
        m, p = msg['method'], msg.get('params') or {}
        if m == 'initialize':
            r = {'protocolVersion': p['protocolVersion'], 'capabilities': {'tools': {}}, 'serverInfo': {'name': 'fake'}}
        elif m == 'tools/list':
            r = {'tools': LATER} if p.get('cursor') else {'tools': TOOLS, 'nextCursor': 'two'}
        elif m == 'tools/call':
            r = {'content': [{'type': 'text', 'text': 'called ' + p['name']}]}
        print(json.dumps({'jsonrpc': '2.0', 'id': msg['id'], 'result': r}), flush=True)
""")


@pytest.fixture(autouse=True)
def folder(monkeypatch):
    path = tempfile.mkdtemp(prefix='cm-', dir='/tmp')  # unix socket paths are short
    monkeypatch.setattr(codeservice, 'FOLDER', path)
    return path


@pytest.fixture
def fake(tmp_path):
    script = tmp_path / 'fake.py'
    script.write_text(FAKE)
    c = codeservice.Connector('fake', [sys.executable, '-I', str(script)], {})
    yield c
    c.stop()


def ask(path, *msgs):
    """Each message over the connector's socket, as pctx's nc sends it -> the answers to those with an id."""
    with socket.socket(socket.AF_UNIX) as s:
        s.connect(path)
        f = s.makefile('rw')
        out = []
        for msg in msgs:
            f.write(json.dumps(msg) + '\n')
            f.flush()
            if 'id' in msg:
                out.append(json.loads(f.readline()))
        return out


@pytest.mark.parametrize(
    ('tool', 'expected'),
    [
        ({'name': 'list_issues'}, True),
        ({'name': 'get_pull_request_reviews'}, True),
        ({'name': 'notion-search'}, True),
        ({'name': 'searchEvents'}, True),
        ({'name': 'create_issue'}, False),
        ({'name': 'update_issue'}, False),
        ({'name': 'merge_pull_request'}, False),
        ({'name': 'add_comment_to_issue'}, False),
        ({'name': 'get_or_create_project'}, False),
        ({'name': 'analyze_issue'}, False),  # no reading word: left out unless marked read-only
        ({'name': 'analyze_issue', 'annotations': {'readOnlyHint': True}}, True),
        ({'name': 'list_issues', 'annotations': {'readOnlyHint': False}}, False),
        ({'name': 'delete_issue', 'annotations': {'readOnlyHint': True}}, False),  # a changing word outweighs the mark
    ],
)
def test_read_only(tool, expected):
    assert codeservice.read_only(tool) is expected


def test_each_connector_runs_through_mcp_remote_and_only_once_it_can_answer(monkeypatch, tmp_path):
    monkeypatch.setattr(connectors, 'STORE', str(tmp_path / 'mcp.json'))
    monkeypatch.setattr(connectors, 'run', lambda cmd, timeout=20: (0, ''))
    monkeypatch.setattr(connectors, 'write_codex_block', lambda d: None)
    connectors.add_shared('linear', connectors.CATALOG['linear']['url'])
    connectors.add_shared('my-tracker', 'https://mcp.example.com/mcp')
    connectors.register_token('github', connectors.GITHUB_MCP, 'Bearer t0k', '@me')
    monkeypatch.setattr(connectors, 'signed_in', lambda name: name == 'my-tracker')
    assert codeservice.specs() == {
        'github': (
            [connectors.MCP_REMOTE, connectors.GITHUB_MCP, '--header', 'Authorization:${CODE_MODE_AUTH}'],
            {'CODE_MODE_AUTH': 'Bearer t0k'},
        ),
        'my_tracker': ([connectors.MCP_REMOTE, 'https://mcp.example.com/mcp'], {}),
    }


def test_pctx_sees_only_the_read_only_tools_and_cannot_call_the_others(fake):
    assert fake.start() and fake.up
    assert [t['name'] for t in fake.tools] == ['list_issues', 'issue', 'searchDocs']
    init, listed, read, write = ask(
        fake.socket,
        {'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {'protocolVersion': '2025-06-18'}},
        {'jsonrpc': '2.0', 'method': 'notifications/initialized'},
        {'jsonrpc': '2.0', 'id': 2, 'method': 'tools/list'},
        {'jsonrpc': '2.0', 'id': 3, 'method': 'tools/call', 'params': {'name': 'list_issues', 'arguments': {}}},
        {'jsonrpc': '2.0', 'id': 4, 'method': 'tools/call', 'params': {'name': 'delete_issue', 'arguments': {}}},
    )
    assert init['result']['serverInfo'] == {'name': 'fake', 'version': '1'}  # pctx needs a version
    assert [t['name'] for t in listed['result']['tools']] == ['list_issues', 'issue', 'searchDocs']
    assert read['result']['content'][0]['text'] == 'called list_issues'
    assert write['result']['isError'] and 'direct tool call' in write['result']['content'][0]['text']


def test_one_copy_serves_every_session(fake):
    fake.start()
    pid = fake.proc.pid
    for ident in (1, 2):
        (answer,) = ask(
            fake.socket, {'jsonrpc': '2.0', 'id': ident, 'method': 'tools/call', 'params': {'name': 'issue'}}
        )
        assert answer['result']['content'][0]['text'] == 'called issue'
    assert fake.proc.pid == pid


def test_a_connector_that_fails_or_hangs_is_left_out_with_why(monkeypatch):
    broken = codeservice.Connector('broken', [sys.executable, '-c', 'import sys; sys.exit(1)'], {})
    assert not broken.start() and not broken.up and broken.error
    monkeypatch.setattr(codeservice, 'PROBE_SECONDS', 0.5)
    hung = codeservice.Connector('hung', [sys.executable, '-c', 'import time; time.sleep(30)'], {})
    assert not hung.start() and 'no answer to initialize' in hung.error and hung.proc is None


def test_pctx_offers_the_connectors_that_answered_and_names_the_rest(fake):
    fake.start()
    config = codeservice.pctx_config([fake], ['sentry', 'broken'])
    assert config['servers'] == [{'name': 'fake', 'command': 'nc', 'args': ['-NU', fake.socket]}]
    assert config['description'].endswith('Not available right now (use their direct tools): broken, sentry.')
    assert 'Not available' not in codeservice.pctx_config([fake], [])['description']
