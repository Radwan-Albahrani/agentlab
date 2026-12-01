"""Agents' companion requests from ~/.agentlab/requests; secret values never reach a result, event or log."""

import json
import os
import re
import time
from collections.abc import Callable
from typing import Literal, TypeGuard, get_args

import cluster
from safe import Folder

from . import host, store
from .settings import AGENTCTL, DATA
from .settings_rule import dumps, normalise

Action = Literal['create', 'remove', 'connect', 'disconnect', 'secret', 'settings', 'restart', 'stop', 'start']
Payload = dict[str, object]  # the request file's JSON object, from the agent
Result = tuple[bool, str]  # (ok, message for the agent)
NAME = re.compile(
    r'^(create|remove|connect|disconnect|secret|settings|restart|stop|start)~companion~'
    r'([a-z0-9][a-z0-9-]{0,28}[a-z0-9])$'
)
MAX_PAYLOAD = 64 * 1024
MAX_PER_TICK = 20  # an agent flooding its folder can't keep the watcher busy
# Keep in step with cli/agentlab/secret.py APP_SECRETS and SHARED_SECRETS.
APP_SECRETS: dict[str, tuple[str, ...]] = {
    'slack': ('owner.txt', 'bot-token.txt', 'app-token.txt', 'user-token.txt'),
    'telegram': ('telegram-owner.txt', 'telegram-bot-token.txt'),
}
SHARED_SECRETS = ('github-app-id.txt', 'github-app-key.pem', 'work-tools.md')  # whatever the apps
APPS = tuple(APP_SECRETS)
Mine = dict[str, list[str]]  # the agent's companions: {name: its apps}


def parse(filename: str) -> tuple[Action, str] | None:
    m = NAME.match(filename)
    if not m or not _is_action(action := m.group(1)):
        return None
    return action, m.group(2)


def _is_action(name: str) -> TypeGuard[Action]:
    return name in get_args(Action)


def companion_containers(name: str) -> list[str]:
    """Asks Docker first (the snapshot may miss new companions), then the inventory (Coolify uuid-named stacks)."""
    stack = f'agentlab-companion-{name}'
    rc, out = host.run(
        ['docker', 'ps', '-a', '--filter', f'label=com.docker.compose.project={stack}', '--format', '{{.Names}}']
    )
    names = out.split() if rc == 0 else []
    return names or [c['name'] for c in store.load('containers.json', {}).get('items') or [] if c.get('stack') == stack]


def _docker(action: Action, name: str, _agent: str, _payload: Payload) -> Result:
    names = companion_containers(name)
    if not names:
        return False, f'companion {name} has no container yet'
    rc, out = host.run(['docker', action, *names], timeout=180)
    return rc == 0, f'{action} {name}: done' if rc == 0 else out[-300:]


def _agentctl(*args: str) -> Result:
    rc, out = host.run(['python3', AGENTCTL, '--json', *args], timeout=1800)
    try:
        reply = json.loads(out[out.index('{') :])
    except ValueError:
        return False, out[-300:] or f'agentctl exited {rc}'
    return reply.get('ok', False), reply.get('error') or '; '.join(reply.get('messages') or []) or 'done'


def _app_list(value: object) -> list[str] | None:
    """The agent's list of chat apps, if it is one: known apps, each once."""
    if not isinstance(value, list) or not value or not all(isinstance(a, str) and a in APPS for a in value):
        return None
    return list(value) if len(set(value)) == len(value) else None


def _create(_action: Action, name: str, agent: str, payload: Payload) -> Result:
    display = str(payload.get('display_name') or name)[:60]
    apps = _app_list(payload.get('apps', ['slack']))
    if apps is None:
        return False, f'apps must be a list of {", ".join(APPS)}, each once (the first is its home app)'
    flags = [arg for app in apps for arg in ('--app', app)]
    return _agentctl('companion', 'create', agent, name, '--display-name', display, *flags)


def _remove(_action: Action, name: str, agent: str, _payload: Payload) -> Result:
    return _agentctl('companion', 'remove', agent, name)


def _apps(action: Action, name: str, agent: str, payload: Payload) -> Result:
    """connect | disconnect: a chat app on or off one of the agent's companions."""
    app = payload.get('app')
    if not isinstance(app, str) or app not in APPS:
        return False, f'app must be one of {", ".join(APPS)}'
    return _agentctl('companion', action, agent, name, app)


def _secret(_action: Action, name: str, _agent: str, payload: Payload, apps: list[str]) -> Result:
    key, value = payload.get('key'), payload.get('value')
    known = [k for app in apps for k in APP_SECRETS.get(app, ())] + list(SHARED_SECRETS)
    if not isinstance(key, str) or key not in known:
        return False, f'unknown secret {key!r} for a {"+".join(apps)} companion; known: {", ".join(known)}'
    if not isinstance(value, str) or not value.strip():
        return False, 'the secret value must be a non-empty string'
    os.makedirs(f'{DATA}/secrets/companions', mode=0o700, exist_ok=True)
    with Folder(f'{DATA}/secrets/companions', name, create=True) as f:
        f.write(key, value.strip() + '\n', mode=0o600)
    return True, f'{key} saved for {name}; it restarts within a minute to pick it up'


def _settings(_action: Action, name: str, _agent: str, payload: Payload, apps: list[str]) -> Result:
    """Each value checked by settings_rule; with the companion's settings-schema.json (written once it ran), only its
    keys are taken. A key with anything refused is left as it was and named in the result."""
    home_app = apps[0].title() if apps else 'Slack'  # 'slack' -> 'Slack', 'telegram' -> 'Telegram', as the hub names it
    os.makedirs(f'{DATA}/companions', exist_ok=True)
    with Folder(f'{DATA}/companions', name, create=True) as f:
        schema = f.read_json('settings-schema.json')
        fields = {d['key']: d for d in schema if isinstance(d, dict)} if isinstance(schema, list) else None
        taken: dict[str, object] = {}
        refused: list[str] = []
        for key, value in payload.items():
            if fields is not None and key not in fields:
                refused.append(f'{key} (not one of its settings)')
                continue
            kept, why = normalise(fields[key] if fields is not None else {}, value, home_app)  # no schema: as it is
            if why:
                refused.append(f'{key} ({why[0]})')
            else:
                taken[key] = kept
        current = f.read_json('settings.json')
        f.write('settings.json', dumps({**(current if isinstance(current, dict) else {}), **taken}))
    message = f'settings of {name} updated: {", ".join(sorted(taken)) or "nothing"}'
    return not refused, message + (f'; refused: {", ".join(refused)}' if refused else '')


HANDLERS: dict[Action, Callable[[Action, str, str, Payload], Result]] = {
    'create': _create,
    'remove': _remove,
    'connect': _apps,
    'disconnect': _apps,
    'restart': _docker,
    'stop': _docker,
    'start': _docker,
}


def decide(action: Action, name: str, agent: str, mine: Mine, payload: object) -> Result:
    if action != 'create' and name not in mine:
        return False, f'{name} is not one of your companions'
    if action in ('create', 'connect', 'disconnect', 'secret', 'settings') and not isinstance(payload, dict):
        return False, 'this request needs a JSON object in the file'
    body = payload if isinstance(payload, dict) else {}  # others ignore it
    if action == 'secret':
        return _secret(action, name, agent, body, mine[name])
    if action == 'settings':
        return _settings(action, name, agent, body, mine[name])
    return HANDLERS[action](action, name, agent, body)


def _payload(text: str | None) -> object:
    if not text or not text.strip():
        return {}
    try:
        return json.loads(text)
    except ValueError:
        return None


def handle(agent: cluster.Agent, mine: Mine) -> None:
    home = os.path.join(agent['path'], 'home')
    if not os.path.isdir(home):
        return
    try:
        requests = Folder(home, '.agentlab/requests')
    except (FileNotFoundError, NotADirectoryError):
        return
    except OSError as e:
        store.event('agent', f'{agent["id"]}: request folder refused', type(e).__name__, ok=False)
        return
    with requests:
        for filename in requests.names()[:MAX_PER_TICK]:
            parsed = parse(filename) if requests.is_file(filename) else None
            text = requests.read(filename, MAX_PAYLOAD + 1) if parsed else None
            requests.remove(filename)  # first: it may hold a secret
            if not parsed:
                continue
            action, name = parsed
            if text is not None and len(text) > MAX_PAYLOAD:
                ok, message = False, f'the request is larger than {MAX_PAYLOAD // 1024} KB'
            else:
                try:
                    ok, message = decide(action, name, agent['id'], mine, _payload(text))
                except Exception as e:  # reported to the agent; never the payload
                    ok, message = False, f'{action} failed: {type(e).__name__}'
            result = {'at': time.time(), 'action': action, 'companion': name, 'ok': ok, 'message': message}
            try:
                with Folder(home, '.agentlab/results', create=True) as results:
                    results.write(filename + '.json', json.dumps(result))
            except OSError as e:
                message += f' (result not written: {type(e).__name__})'
            store.event('companion', f'{agent["id"]}: {action} {name}', message, ok=ok)


def handle_all() -> None:
    cfg = cluster.load()
    owned: dict[str, Mine] = {}  # agent id -> its companions
    for c in cfg.get('companions') or []:
        owned.setdefault(c.get('agent'), {})[c.get('name')] = list(c.get('apps') or ['slack'])
    for a in cfg.get('agents') or []:
        if a.get('id') and a.get('path'):
            handle(a, owned.get(a['id'], {}))
