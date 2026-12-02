"""Companion bridge into this agent's T3, keyed by ~/.config/agent/bridge-key (no file = bridge off). A chat a
companion bot starts (`companion`: its name) speaks for that companion's record on Docket (docket.grant)."""

import hmac
import json
import os
import subprocess
import threading
from typing import Any

import docket
import t3tools
from util import HOME, WORKSPACE, agent_t3

Json = dict[str, Any]
Reply = tuple[int, Json]  # (HTTP status, JSON body)

KEY_FILE = os.path.join(HOME, '.config', 'agent', 'bridge-key')
ROUTES = (
    '/api/t3/start',
    '/api/t3/send',
    '/api/t3/respond',
    '/api/t3/stop',
    '/api/t3/archive',
    '/api/t3/release',
    '/api/t3/triage',
    '/api/t3/escalate',
)
T3_SETTINGS = os.path.join(HOME, '.t3', 'userdata', 'settings.json')
CLAUDE_SETTINGS = os.path.join(HOME, '.claude', 'settings.json')
LOW_EFFORT = {'claudeAgent': 'effort=low', 'codex': 'reasoningEffort=low'}  # by provider driver
_releasing: set[str] = set()
_lock = threading.Lock()


def authorized(key: str) -> tuple[bool, str]:
    """(ok, why not) for the companion's X-Agent-Key; compared in constant time, so timing never leaks the key."""
    try:
        with open(KEY_FILE) as f:
            want = f.read().strip()
    except OSError:
        return False, 'bridge disabled'
    return (True, '') if want and hmac.compare_digest(key.encode(), want.encode()) else (False, 'bad key')


def handle(path: str, body: Json) -> Reply:
    if path == '/api/t3/triage':
        return _result(*triage(str(body.get('message', ''))[:20000]))
    if path == '/api/t3/respond':
        return _result(*t3tools.answer(str(body.get('thread', '')), str(body.get('message', ''))))
    if path == '/api/t3/stop':
        return _result(*t3tools.interrupt(str(body.get('thread', ''))))
    if path == '/api/t3/archive':
        return _result(*t3tools.archive(str(body.get('thread', ''))))
    if path == '/api/t3/release':
        return _result(*release(str(body.get('thread', ''))))
    if path == '/api/t3/escalate':
        return _result(*escalate(str(body.get('thread', ''))))
    if path == '/api/t3/start':
        title = ['--title', str(body['title'])[:120]] if body.get('title') else []
        model = fast_args() if body.get('tier') == 'fast' else []
        args = ['start', '--json', *title, *model, str(body.get('project') or WORKSPACE), '-']
        p = docket.persona_of_container(str(body.get('companion') or ''))
        if p is None:
            return _thread_cli(args, body)
        return start_as(p, args, body)
    return _thread_cli(['send', '--json', str(body.get('thread', '')), '-'], body)


def start_as(p: Json, args: list[str], body: Json) -> Reply:
    """A companion bot's chat, granted to its record as it starts: it gets the companion's Docket tools, and the
    role the owner wrote for it before the bot's own words."""
    role = f'You work as {p["name"]}. The owner describes your role:\n{p["prompt"]}\n\n' if p['prompt'] else ''
    with docket.granting():
        code, reply = _thread_cli(args, {'message': role + str(body.get('message', ''))})
        result = reply.get('result')
        tid = str(result.get('threadId') or '') if isinstance(result, dict) else ''
        if tid:
            docket.grant(tid, p['id'])
    return code, reply


def _result(ok: bool, out: object) -> Reply:
    return (200 if ok else 500), {'ok': ok, 'result': out}


def _thread_cli(args: list[str], body: Json) -> Reply:
    try:
        p = subprocess.run(
            [t3tools.binary(), 'thread', *args],
            input=str(body.get('message', '')),
            capture_output=True,
            text=True,
            timeout=90,
            cwd=WORKSPACE,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return 504, {'error': 't3 timed out'}
    try:
        out = json.loads(p.stdout)
    except ValueError:
        out = {'raw': p.stdout[-2000:]}
    return (200 if p.returncode == 0 else 500), {'ok': p.returncode == 0, 'result': out, 'stderr': p.stderr[-1000:]}


def release(thread: str) -> tuple[bool, str | Json]:
    """A finished PR review: the worktrees of its chat and its workers are dropped now, in the background (they only
    read the code, so nothing in them is kept) -> (ok, detail)."""
    if not thread:
        return False, 'no thread'
    with _lock:
        if thread not in _releasing:
            _releasing.add(thread)
            threading.Thread(target=_release, args=(thread,), daemon=True).start()
    return True, {'releasing': thread}


def _release(thread: str) -> None:
    try:
        trees = [w for w in _worktrees_of(thread) or {} if os.path.exists(w)]
        if trees:
            print(f'release {thread}: {_remove(trees)}', flush=True)
    finally:
        with _lock:
            _releasing.discard(thread)


def _worktrees_of(thread: str) -> dict[str, float | None] | None:
    """{worktree: finished at | None while a chat on it runs} for the chat and its workers; None if T3 can't say."""
    got = agent_t3('worktrees-of', thread)
    return got if isinstance(got, dict) else None


def _remove(paths: list[str]) -> str:
    """agent-worktree-remove, keeping nothing -> its summary line."""
    try:
        p = subprocess.run(
            ['agent-worktree-remove'],
            input=''.join(f'{w}\n' for w in paths),
            env={**os.environ, 'DISCARD': '1', 'DRY': ''},
            capture_output=True,
            text=True,
            timeout=1800,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as e:
        return f'{type(e).__name__}: {e}'
    return (p.stdout.strip().splitlines() or [p.stderr.strip()[-300:]])[-1]


def _t3_settings() -> Json:
    try:
        with open(T3_SETTINGS) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def default_model() -> str:
    return _t3_settings().get('defaultModelSelection', {}).get('model', '')


def fast_model() -> Json | None:
    """T3's quick text model when it runs on the default model's provider and is another model (a chat can switch
    models within its provider only), else None."""
    s = _t3_settings()
    default, fast = s.get('defaultModelSelection') or {}, s.get('textGenerationModelSelection') or {}
    same = fast.get('instanceId') and fast.get('instanceId') == default.get('instanceId')
    return fast if same and fast.get('model') and fast.get('model') != default.get('model') else None


def fast_args() -> list[str]:
    """`t3 thread start` flags for the fast model at low effort; [] (the default model) when there is none."""
    fast = fast_model()
    if not fast:
        return []
    instance = fast['instanceId']
    driver = (_t3_settings().get('providerInstances', {}).get(instance) or {}).get('driver', instance)
    effort = ['--option', LOW_EFFORT[driver]] if driver in LOW_EFFORT else []
    return ['--provider', instance, '--model', fast['model'], *effort]


def escalate(thread: str) -> tuple[bool, str | Json]:
    """The chat's next turns run on the default model (it keeps its whole conversation) -> (ok, detail)."""
    selection = _t3_settings().get('defaultModelSelection')
    if not thread or not selection:
        return False, 'no thread' if not thread else 'no default model'
    return t3tools.configure(thread, selection)


def _claude_env() -> dict[str, str]:
    """The environment for a bare `claude` call: Claude's own settings env (the account pool's address), which
    --setting-sources '' leaves out."""
    try:
        with open(CLAUDE_SETTINGS) as f:
            extra = json.load(f).get('env') or {}
    except (OSError, ValueError):
        extra = {}
    return {**os.environ, **{str(k): str(v) for k, v in extra.items()}}


def triage(prompt: str) -> tuple[bool, str]:
    """One quick read-only model call on the T3 default provider -> (ok, text)."""
    out = f'/tmp/triage-{os.getpid()}-{threading.get_ident()}.txt'
    try:
        if default_model().startswith('claude'):
            # no MCP servers, settings, tools or saved session: about 2 s instead of 4-7
            p = subprocess.run(
                [
                    'claude',
                    '-p',
                    '--model',
                    'haiku',
                    '--max-turns',
                    '1',
                    '--strict-mcp-config',
                    '--setting-sources',
                    '',
                    '--tools',
                    '',
                    '--no-session-persistence',
                ],
                input=prompt,
                capture_output=True,
                text=True,
                timeout=120,
                cwd='/tmp',
                env=_claude_env(),
                check=False,
            )
            return p.returncode == 0 and bool(p.stdout.strip()), p.stdout.strip() or p.stderr[-300:]
        p = subprocess.run(
            [
                'codex',
                'exec',
                '--skip-git-repo-check',
                '--ephemeral',
                '-s',
                'read-only',
                '-c',
                'model_reasoning_effort="low"',
                '-o',
                out,
                '-',
            ],
            input=prompt,
            capture_output=True,
            text=True,
            timeout=120,
            cwd='/tmp',
            check=False,
        )
        text = ''
        if os.path.exists(out):
            with open(out) as f:
                text = f.read()
        return p.returncode == 0 and bool(text), text or p.stderr[-300:]
    except (OSError, subprocess.SubprocessError) as e:
        return False, f'{type(e).__name__}: {e}'[:300]
    finally:
        if os.path.exists(out):
            os.remove(out)
