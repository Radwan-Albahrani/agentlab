"""Docket's MCP server: each chat gets the tools of whom it speaks for, decided by the server (a companion's granted
chat: the companion's; any other: the owner's set for the agent's own chats), over the agent's key only; the tools
change the board through docket.py; the relay carries T3's thread id; the old personas migrate."""

import io
import json
import subprocess
import threading
import time
import tomllib
from http.server import ThreadingHTTPServer

import bridge
import docket
import docketapi
import docketmcp
import pytest
from conftest import load_script

relay = load_script('docket-mcp')


@pytest.fixture(autouse=True)
def board(monkeypatch, tmp_path):
    monkeypatch.setattr(docket, 'STATE', str(tmp_path / 'state'))
    monkeypatch.setattr(docket, 'DB', str(tmp_path / 'state' / 'docket.db'))
    monkeypatch.setattr(docket, 'SETTINGS', str(tmp_path / 'config' / 'docket.json'))
    monkeypatch.setattr(docket, 'COMPANIONS', str(tmp_path / 'config' / 'companions.json'))
    monkeypatch.setattr(docket, 'OLD_PERSONAS', str(tmp_path / 'config' / 'docket-personas.json'))
    monkeypatch.setattr(docket, 'LIVE_COMPANIONS', str(tmp_path / 'agentlab' / 'companions.json'))
    monkeypatch.setattr(docket, '_listeners', [])
    monkeypatch.setattr(docket, '_comment_listeners', [])
    monkeypatch.setattr(docketmcp, 'KEY', str(tmp_path / 'config' / 'docket-mcp-key'))
    monkeypatch.setattr(docketmcp, 'CODEX', str(tmp_path / 'codex' / 'config.toml'))
    return tmp_path


def rpc(thread, method, **params):
    return docketmcp.answer({'jsonrpc': '2.0', 'id': 7, 'method': method, 'params': params}, docketmcp.caller(thread))


def listed(thread):
    return [t['name'] for t in rpc(thread, 'tools/list')['result']['tools']]


def call(thread, name, **args):
    result = rpc(thread, 'tools/call', name=name, arguments=args)['result']
    text = result['content'][0]['text']
    return (False, text) if result.get('isError') else (True, json.loads(text))


def companion(name='QA', tools=('get_issue', 'comment'), **extra):
    return docket.save_persona({'name': name, 'tools': list(tools), **extra})


def test_a_companions_chat_lists_and_calls_only_its_own_tools():
    qa = companion()
    docket.grant('t-qa', qa['id'])
    card = docket.new_card('Login loops', by='owner')
    assert listed('t-qa') == ['get_issue', 'comment']
    ok, why = call('t-qa', 'move_issue', issue='AGE-1', status='Done')
    assert not ok and 'not one of your Docket tools' in why and 'QA' in why
    assert docket.must(card['id'])['status'] == 'backlog'  # refused by the server, nothing changed
    assert call('t-qa', 'comment', issue='AGE-1', body='Looks like a cookie.')[0]
    assert docket.comments(card['id'])[0]['author'] == {'kind': 'persona', 'id': qa['id'], 'name': 'QA'}
    docket.delete_persona(qa['id'])
    assert listed('t-qa') == [] and not call('t-qa', 'get_issue', issue='AGE-1')[0]  # removed: its chats lose all


def test_the_agents_own_chats_get_the_owners_set_and_the_owner_changes_it():
    docket.new_card('A', by='owner')
    assert listed('t-owner') == list(docket.TOOLS) and listed('') == list(docket.TOOLS)  # also outside T3
    status, out = docketapi.act({'op': 'companion_tools', 'companion': 'agent', 'tools': ['get_issue', 'board_info']})
    assert status == 200, out
    assert listed('t-owner') == ['get_issue', 'board_info'] and not call('t-owner', 'create_issue', title='B')[0]
    assert docketapi.act({'op': 'companion_tools', 'companion': 'agent', 'tools': ['merge']})[0] == 400
    qa = companion()
    docketapi.act(
        {'op': 'companion_tools', 'companion': qa['id'], 'tools': ['search_issues'], 'connectors': ['sentry']}
    )
    assert (docket.persona('qa')['tools'], docket.persona('qa')['connectors']) == (['search_issues'], ['sentry'])
    view = docketapi.mcp()
    assert view['default'] == ['get_issue', 'board_info'] and view['companions'][0]['tools'] == ['search_issues']
    assert {t['name']: t['writes'] for t in view['tools']}['create_issue'] is True


def test_the_tools_change_the_board_through_docket_and_never_merge_or_archive():
    assert set(docketmcp.TOOLS) == set(docket.TOOLS) and set(docket.READ_TOOLS) < set(docket.TOOLS)
    assert not any(w in name for name in docket.TOOLS for w in ('merge', 'archive', 'delete', 'stop', 'decide'))
    me = 't-agent'
    ok, made = call(me, 'create_issue', title='Rate limit sign-in', priority=2, labels=['auth'], assignee='owner')
    assert ok and made['made'] == 'AGE-1' and made['assignee'] == 'owner'
    assert not call(me, 'create_issue', title='X', status='Done')[0]  # new issues are never born done
    assert call(me, 'create_sub_issue', parent='AGE-1', title='Test it')[1]['parent'] == 'AGE-1'
    assert call(me, 'update_issue', issue='AGE-1', add_labels=['security'], estimate=3, due='2026-12-24')[0]
    assert call(me, 'link_issues', issue='AGE-2', type='blocks', to='AGE-1')[0]
    ok, issue = call(me, 'get_issue', issue='age-1')
    assert ok and issue['labels'] == ['auth', 'security'] and issue['sub_issues'] == ['AGE-2']
    assert issue['relations'] == [{'type': 'blocked_by', 'issue': 'AGE-2'}]
    assert call(me, 'move_issue', issue='AGE-1', status='Ready')[1]['status'] == 'Ready'
    ok, said = call(me, 'comment', issue='AGE-1', body='On it.')
    assert call(me, 'react', comment=said['comment'], emoji='👍')[1]['reactions'] == {'👍': 1}
    card = docket.must('AGE-1')
    assert docket.comments(card['id'])[0]['local'] is True  # the agent's words go to Linear on the owner's OK
    docket.set_stage(card, 'queued')
    assert 'only the owner moves it' in call(me, 'move_issue', issue='AGE-1', status='Backlog')[1]
    assert call(me, 'search_issues', query='rate')[1]['issues'][0]['stage'] == 'queued'
    assert [h['by'] for h in docket.history(card['id']) if h['kind'] == 'created'] == ['agent']


def test_start_work_assigns_and_readies_and_pickup_stays_the_owners():
    qa = companion(tools=['start_work'])
    docket.grant('t-qa', qa['id'])
    docket.new_card('A', by='owner')
    ok, out = call('t-qa', 'start_work', issue='AGE-1', **{'as': '@qa'})
    card = docket.must('AGE-1')
    assert ok and out['pickup'] == 'auto'
    assert (card['status'], card['agent'], card['persona']) == ('ready', True, qa['id'])
    assert card['stage'] == ''  # no run started here: pickup follows the owner's setting
    docket.set_stage(card, 'queued')
    assert not call('t-qa', 'start_work', issue='AGE-1')[0]


def test_a_chat_still_starting_waits_for_its_grant_and_never_sees_the_agents_tools(monkeypatch):
    qa = companion()
    seen = {}
    with docket.granting():
        asker = threading.Thread(target=lambda: seen.update(tools=listed('t-new')))
        asker.start()
        time.sleep(0.2)
        assert asker.is_alive()  # the new chat's first request waits for the start to finish
        docket.grant('t-new', qa['id'])
    asker.join(5)
    assert seen['tools'] == ['get_issue', 'comment']
    monkeypatch.setattr(docket, 'GRANT_WAIT_S', 0.1)
    with docket.granting():
        assert listed('t-slow') == []  # still starting past the wait: no tools at all, never the agent's


def serve(tmp_path):
    server = ThreadingHTTPServer(('127.0.0.1', 0), docketmcp.Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f'http://127.0.0.1:{server.server_address[1]}/mcp'


def test_the_relay_brings_t3s_thread_and_only_this_agents_key_is_taken(tmp_path, monkeypatch):
    qa = companion()
    docket.grant('t-qa', qa['id'])
    docket.new_card('A', by='owner')
    server, url = serve(tmp_path)
    try:
        monkeypatch.setattr(relay, 'URL', url)
        monkeypatch.setattr(relay, 'KEY', docketmcp.KEY)
        docketmcp.key()
        line = json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': 'tools/list'})
        assert [t['name'] for t in json.loads(relay.relay(line, 't-qa'))['result']['tools']] == ['get_issue', 'comment']
        assert relay.relay(json.dumps({'jsonrpc': '2.0', 'method': 'notifications/initialized'}), 't-qa') == ''
        other = tmp_path / 'other-agent-key'  # another agent's (another owner's) key, on this board's server
        other.write_text('f' * 64)
        monkeypatch.setattr(relay, 'KEY', str(other))
        refused = json.loads(relay.relay(line, 't-qa'))
        assert refused['error']['message'] == 'Docket refused this chat (401)'
        monkeypatch.setattr(relay, 'URL', 'http://127.0.0.1:9/mcp')
        assert 'not reachable' in json.loads(relay.relay(line, 't-qa'))['error']['message']
    finally:
        server.shutdown()
        server.server_close()
    monkeypatch.setenv('T3CODE_THREAD_ID', 't-qa')
    sent = []
    monkeypatch.setattr(relay, 'relay', lambda line, thread: sent.append(thread) or '{"ok": 1}')
    monkeypatch.setattr('sys.stdin', io.StringIO(line + '\n\n'))
    monkeypatch.setattr('sys.stdout', io.StringIO())
    relay.main()
    assert sent == ['t-qa']


def test_the_old_personas_migrate_once_to_the_mcp_tools(tmp_path):
    old = [{'id': 'p1', 'name': 'QA', 'handle': 'qa', 'tools': ['labels', 'subissues']},
           {'id': 'p2', 'name': 'Release', 'handle': 'release', 'tools': ['status', 'priority']},
           {'id': 'p3', 'name': 'Quiet', 'handle': 'quiet', 'tools': []}]  # fmt: skip
    (tmp_path / 'config').mkdir()
    (tmp_path / 'config' / 'docket-personas.json').write_text(json.dumps(old))
    got = {p['handle']: p['tools'] for p in docket.personas()}
    assert got == {
        'qa': ['search_issues', 'get_issue', 'board_info', 'update_issue', 'create_sub_issue'],
        'release': ['search_issues', 'get_issue', 'board_info', 'update_issue', 'move_issue'],
        'quiet': ['search_issues', 'get_issue', 'board_info'],
    }
    assert all(p['container'] == '' and p['connectors'] == [] for p in docket.personas())
    docket.save_persona({'id': 'p3', 'tools': ['comment']})
    assert docket.persona('quiet')['tools'] == ['comment']  # once: the new record is the one read from now on
    kept = docket.save_persona({'name': 'Old screen', 'tools': ['labels']})  # a screen from before saves old names
    assert kept['tools'] == ['search_issues', 'get_issue', 'board_info', 'update_issue']


def test_a_companion_bots_chat_speaks_for_its_record_and_one_without_a_record_starts_as_before(monkeypatch):
    calls = []

    def run(cmd, **kw):
        calls.append(kw.get('input'))
        return subprocess.CompletedProcess(cmd, 0, json.dumps({'threadId': f'b{len(calls)}'}), '')

    monkeypatch.setattr(bridge.subprocess, 'run', run)
    leafy = companion('Leafy', tools=['search_issues'], container='leafy', prompt='Keep it short.')
    assert bridge.handle('/api/t3/start', {'project': '/p', 'message': 'Fix the login', 'companion': 'leafy'})[0] == 200
    assert calls[-1] == 'You work as Leafy. The owner describes your role:\nKeep it short.\n\nFix the login'
    assert docket.grant_of('b1') == leafy['id'] and listed('b1') == ['search_issues']
    bridge.handle('/api/t3/start', {'project': '/p', 'message': 'hi', 'companion': 'other-bot'})
    assert calls[-1] == 'hi' and docket.grant_of('b2') == '' and listed('b2') == list(docket.TOOLS)
    with pytest.raises(docket.DocketError, match='another companion has it'):
        companion('Two', container='leafy')  # one record per bot


def test_registration_puts_the_relay_in_claude_code_and_codex(monkeypatch, board):
    ran = []
    monkeypatch.setattr(docketmcp, 'run', lambda cmd, timeout=20: ran.append(cmd) or (0, ''))
    relay = board / 'docket-mcp'
    relay.write_text('')
    monkeypatch.setattr(docketmcp, 'RELAY', str(relay))
    (board / 'codex').mkdir()
    (board / 'codex' / 'config.toml').write_text('model = "o3"\n\n[mcp_servers.linear]\nurl = "https://x"\n')
    assert docketmcp.register() == '' and docketmcp.register() == ''
    text = (board / 'codex' / 'config.toml').read_text()
    assert text.count(docketmcp.CODEX_BEGIN) == 1
    codex = tomllib.loads(text)
    assert codex['mcp_servers']['docket']['command'] == str(relay) and codex['model'] == 'o3'
    assert ran[-1].startswith('claude mcp add-json docket ') and f'"command": "{relay}"' in ran[-1]
    # no relay (the host agent): the server comes out of both, the rest of Codex's config stays
    relay.unlink()
    assert docketmcp.register() == ''
    codex = tomllib.loads((board / 'codex' / 'config.toml').read_text())
    assert 'docket' not in codex['mcp_servers'] and codex['mcp_servers']['linear'] and codex['model'] == 'o3'
    assert ran[-1] == 'claude mcp remove docket -s user'
