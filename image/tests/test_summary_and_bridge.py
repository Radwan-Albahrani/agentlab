import json
import os
import subprocess

import bridge
import pytest
import summary


@pytest.fixture
def cgroup(tmp_path, monkeypatch):
    monkeypatch.setattr(summary, 'CGROUP', str(tmp_path))
    (tmp_path / 'memory.current').write_text(str(3 * 2**30))
    (tmp_path / 'memory.stat').write_text(f'anon 1\nactive_file {2**30}\ninactive_file {2**29}\n')
    (tmp_path / 'memory.max').write_text(str(12 * 2**30))
    return tmp_path


def test_resources_exclude_file_cache_and_read_the_limit(cgroup, monkeypatch, tmp_path):
    status = tmp_path / 'status.json'
    status.write_text(json.dumps({'running': ['npm run build · web'], 'waiting': ['bun test · api']}))
    monkeypatch.setattr(summary, 'THROTTLE_STATUS', str(status))
    assert summary.resources() == {
        'usedMB': 1536,
        'limitMB': 12288,
        'running': ['npm run build · web'],
        'waiting': ['bun test · api'],
        'paused': 0,
    }


def test_unlimited_and_unreadable(cgroup, monkeypatch):
    (cgroup / 'memory.max').write_text('max\n')
    monkeypatch.setattr(summary, 'THROTTLE_STATUS', '/nonexistent')
    # no limit (the host agent): the machine's memory
    monkeypatch.setattr(summary, '_total_mb', lambda: 64000)
    assert summary.resources()['limitMB'] == 64000 and summary.resources()['running'] == []
    monkeypatch.setattr(summary, 'CGROUP', '/nonexistent')
    assert summary.memory() == (None, None)


def test_memory_is_our_own_cgroup(cgroup, monkeypatch, tmp_path):
    unit = cgroup / 'system.slice' / 'agentlab-host-agent.service'
    unit.mkdir(parents=True)
    (unit / 'memory.current').write_text(str(2**30))
    (unit / 'memory.stat').write_text('anon 1\n')
    (unit / 'memory.max').write_text('max\n')
    proc = tmp_path / 'cgroup'
    proc.write_text('0::/system.slice/agentlab-host-agent.service\n')
    real = open
    monkeypatch.setattr('builtins.open', lambda p, *a, **k: real(proc if p == '/proc/self/cgroup' else p, *a, **k))
    monkeypatch.setattr(summary, '_total_mb', lambda: 64000)
    assert summary.memory() == (1024, 64000)
    proc.write_text('0::/\n')  # a container's own cgroup namespace
    assert summary.memory() == (1536, 12288)


def test_bridge_runs_the_t3_of_the_running_server(tmp_path):
    assert bridge.t3tools.binary(str(tmp_path)) == 't3'
    (tmp_path / 'userdata').mkdir()
    (tmp_path / 'userdata' / 'server-runtime.json').write_text(json.dumps({'serverVersion': '0.1.9'}))
    assert bridge.t3tools.binary(str(tmp_path)) == 't3'  # that version's binary is gone
    old = tmp_path / 'runtime' / 'versions' / '0.1.9'
    old.mkdir(parents=True)
    (old / 't3').write_text('#!/bin/sh\n')
    (old / 't3').chmod(0o755)
    assert bridge.t3tools.binary(str(tmp_path)) == str(old / 't3')


def test_bridge_key(tmp_path, monkeypatch):
    monkeypatch.setattr(bridge, 'KEY_FILE', str(tmp_path / 'bridge-key'))
    assert bridge.authorized('anything') == (False, 'bridge disabled')
    (tmp_path / 'bridge-key').write_text('\n')
    assert bridge.authorized('') == (False, 'bad key')  # an empty key file opens nothing
    (tmp_path / 'bridge-key').write_text('s3cret\n')
    assert bridge.authorized('s3cret') == (True, '')
    assert bridge.authorized('nope') == (False, 'bad key')
    assert bridge.authorized('') == (False, 'bad key')


def test_bridge_routes_dispatch_to_t3_tools(monkeypatch):
    monkeypatch.setattr(bridge.t3tools, 'answer', lambda thread, message: (True, {'answered': [thread, message]}))
    monkeypatch.setattr(bridge.t3tools, 'interrupt', lambda thread: (False, 'no run'))
    monkeypatch.setattr(bridge.t3tools, 'archive', lambda thread: (True, {'archived': thread}))
    assert bridge.handle('/api/t3/respond', {'thread': 't1', 'message': 'yes'}) == (
        200,
        {'ok': True, 'result': {'answered': ['t1', 'yes']}},
    )
    assert bridge.handle('/api/t3/stop', {'thread': 't1'}) == (500, {'ok': False, 'result': 'no run'})
    assert bridge.handle('/api/t3/archive', {'thread': 't1'}) == (200, {'ok': True, 'result': {'archived': 't1'}})


def test_a_finished_reviews_worktrees_are_dropped_at_once_even_while_its_chat_winds_down(monkeypatch, tmp_path):
    review, lane = str(tmp_path / 'review'), str(tmp_path / 'lane')
    os.makedirs(review)
    removed = []

    def run(cmd, input=None, env=None, **kw):
        if cmd[0] == 'agent-t3':
            assert cmd[1:] == ['worktrees-of', 'lead']
            out = {review: None, lane: 1.0}  # the lead still settling; the lane's checkout already gone
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(out), stderr='')
        assert cmd == ['agent-worktree-remove'] and env['DISCARD'] == '1'
        removed.append(input.split())
        return subprocess.CompletedProcess(cmd, 0, stdout='removed 1 worktrees: review\n', stderr='')

    monkeypatch.setattr(bridge.subprocess, 'run', run)
    bridge._release('lead')
    assert removed == [[review]] and not bridge._releasing


def test_release_needs_a_chat_and_does_nothing_when_t3_cannot_say(monkeypatch):
    calls = []
    monkeypatch.setattr(
        bridge.subprocess, 'run', lambda cmd, **kw: calls.append(cmd) or subprocess.CompletedProcess(cmd, 1, '', 'x')
    )
    bridge._release('lead')
    assert calls == [['agent-t3', 'worktrees-of', 'lead']]
    assert bridge.handle('/api/t3/release', {}) == (500, {'ok': False, 'result': 'no thread'})


def _t3_settings(tmp_path, monkeypatch, **settings):
    path = tmp_path / 'settings.json'
    path.write_text(json.dumps(settings))
    monkeypatch.setattr(bridge, 'T3_SETTINGS', str(path))


def test_a_fast_start_runs_on_t3s_quick_model_at_low_effort(tmp_path, monkeypatch):
    opus, haiku = {'instanceId': 'claudeAgent', 'model': 'opus'}, {'instanceId': 'claudeAgent', 'model': 'haiku'}
    _t3_settings(tmp_path, monkeypatch, defaultModelSelection=opus, textGenerationModelSelection=haiku)
    calls = []
    monkeypatch.setattr(
        bridge.subprocess,
        'run',
        lambda cmd, **kw: calls.append(cmd) or subprocess.CompletedProcess(cmd, 0, '{"threadId": "t1"}', ''),
    )
    assert bridge.handle('/api/t3/start', {'project': '/p', 'message': 'hi', 'tier': 'fast'})[0] == 200
    assert calls[-1][2:8] == ['start', '--json', '--provider', 'claudeAgent', '--model', 'haiku']
    assert calls[-1][8:] == ['--option', 'effort=low', '/p', '-']
    bridge.handle('/api/t3/start', {'project': '/p', 'message': 'hi'})
    assert calls[-1][2:] == ['start', '--json', '/p', '-']  # no tier: the default model


def test_no_fast_model_on_another_provider_and_escalate_sets_the_default(tmp_path, monkeypatch):
    opus = {'instanceId': 'claudeAgent', 'model': 'opus'}
    _t3_settings(
        tmp_path, monkeypatch, defaultModelSelection=opus, textGenerationModelSelection={'instanceId': 'codex'}
    )
    assert bridge.fast_model() is None and bridge.fast_args() == []
    set_to = []
    monkeypatch.setattr(bridge.t3tools, 'configure', lambda thread, sel: set_to.append((thread, sel)) or (True, {}))
    assert bridge.handle('/api/t3/escalate', {'thread': 't1'}) == (200, {'ok': True, 'result': {}})
    assert set_to == [('t1', opus)]
    assert bridge.handle('/api/t3/escalate', {}) == (500, {'ok': False, 'result': 'no thread'})
