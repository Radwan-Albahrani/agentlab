"""Companions: <data>/state/companions.json is the source of truth; cluster.toml [[companions]] only seeds it once."""

import datetime
import json
import os
import shutil
from collections.abc import Sequence

from . import apply, config, deploy, render
from .config import Cluster, CompanionState
from .util import Failed, Needs, Plan, need_root, say, write_if_changed


def save_state(data: str, state: CompanionState) -> None:
    path = config.state_file(data)
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    write_if_changed(path, json.dumps(state, indent=1) + '\n', mode=0o600)


def _now() -> str:
    return datetime.datetime.now(datetime.UTC).isoformat(timespec='seconds')


def persist_seeds(cfg: Cluster) -> None:
    """Record the cluster.toml companions this apply takes over (call only when really applying)."""
    if not cfg.get('seed'):
        return
    state = config.load_state(cfg['data'])
    for c in cfg['companions']:
        if c['name'] in cfg['seed']:
            state['companions'].append({**c, 'created_at': _now()})
    state['seeded'] = sorted(set(state['seeded']) | set(cfg['seed']))
    save_state(cfg['data'], state)


def create(
    config_path: str, agent_id: str, name: str, display_name: str = '', apps: Sequence[str] = ('slack',)
) -> dict[str, str]:
    need_root('agentctl companion create')
    cfg = config.load(config_path)
    config.agent(cfg, agent_id)
    policy = cfg['companion_policy']
    if not policy['self_service']:
        raise Needs('agents may not create companions here ([companion_policy] self_service = false): ask an admin')
    if not config.AGENT_COMPANION.match(name) or name in config.RESERVED:
        raise Failed(f'{name!r}: a companion name is 2-30 lowercase letters, digits and dashes')
    if any(c['name'] == name for c in cfg['companions']):
        raise Failed(f'the name {name} is taken; pick another')
    try:
        checked = config.companion_apps(list(apps))
    except ValueError as e:
        raise Failed(str(e)) from None
    mine = [c for c in cfg['companions'] if c['agent'] == agent_id]
    if policy['max_per_agent'] and len(mine) >= policy['max_per_agent']:
        raise Failed(
            f'{agent_id} already has {len(mine)} companions (the limit is {policy["max_per_agent"]}); remove one first'
        )
    persist_seeds(cfg)
    state = config.load_state(cfg['data'])
    state['companions'].append(
        {
            'name': name,
            'display_name': (display_name or name)[:60],
            'apps': checked,
            'agent': agent_id,
            'created_at': _now(),
        }
    )
    save_state(cfg['data'], state)
    apply.apply(config.load(config_path), config_path, only={f'agentlab-companion-{name}'})
    say(f'companion {name} created for {agent_id} on {", ".join(checked)}')
    return {'companion': name, 'agent': agent_id}


def connect(config_path: str, agent_id: str, name: str, app: str) -> dict[str, str]:
    """Adds a chat app to one of the agent's companions (one companion, reachable on several apps)."""
    return _change_apps(config_path, agent_id, name, app, add=True)


def disconnect(config_path: str, agent_id: str, name: str, app: str) -> dict[str, str]:
    """Removes a chat app from one of the agent's companions; its last app stays (remove the companion instead)."""
    return _change_apps(config_path, agent_id, name, app, add=False)


def _change_apps(config_path: str, agent_id: str, name: str, app: str, add: bool) -> dict[str, str]:
    need_root(f'agentctl companion {"connect" if add else "disconnect"}')
    cfg = config.load(config_path)
    comp = next((c for c in cfg['companions'] if c['name'] == name), None)
    if not comp or comp['agent'] != agent_id:
        raise Failed(f'{agent_id} has no companion {name}')
    have = comp['apps']
    if add and app in have:
        raise Failed(f'{name} is already on {app}')
    if not add and app not in have:
        raise Failed(f'{name} is not on {app} (it runs {", ".join(have)})')
    if not add and len(have) == 1:
        raise Failed(f'{app} is the only app of {name}; remove the companion instead')
    try:
        apps = config.companion_apps([*have, app] if add else [a for a in have if a != app])
    except ValueError as e:
        raise Failed(str(e)) from None
    persist_seeds(cfg)
    state = config.load_state(cfg['data'])
    for entry in state['companions']:
        if entry.get('name') == name:
            entry['apps'] = apps
            entry.pop('app', None)
            entry.pop('kind', None)
    save_state(cfg['data'], state)
    apply.apply(config.load(config_path), config_path, only={f'agentlab-companion-{name}'})
    say(f'companion {name} now runs on {", ".join(apps)}')
    return {'companion': name, 'agent': agent_id, 'apps': ','.join(apps)}


def remove(config_path: str, agent_id: str, name: str) -> dict[str, str]:
    """Stops and deletes one of the agent's companions; its data is archived, its code (the agent's checkout) stays."""
    need_root('agentctl companion remove')
    cfg = config.load(config_path)
    comp = next((c for c in cfg['companions'] if c['name'] == name), None)
    if not comp or comp['agent'] != agent_id:
        raise Failed(f'{agent_id} has no companion {name}')
    persist_seeds(cfg)
    plan = Plan(False)
    deploy.remove(cfg, f'agentlab-companion-{name}', plan)
    state = config.load_state(cfg['data'])
    state['companions'] = [e for e in state['companions'] if e.get('name') != name]
    save_state(cfg['data'], state)
    src = f'{cfg["data"]}/companions/{name}'
    if os.path.isdir(src):
        base = f'{cfg["data"]}/companions/.removed/{name}-{datetime.date.today().isoformat()}'
        dest, n = base, 1
        while os.path.exists(dest):
            n += 1
            dest = f'{base}-{n}'
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        plan.do(f'archive {src} to {dest}', fn=lambda: shutil.move(src, dest))
    apply.apply(config.load(config_path), config_path, only=set())
    say(f'companion {name} removed; its code stays in {render.companion_checkout(cfg, comp)}')
    return {'companion': name, 'agent': agent_id}


def owner_of(cfg: Cluster, name: str) -> str:
    comp = next((c for c in cfg['companions'] if c['name'] == name), None)
    if not comp:
        raise Failed(f'no companion {name}')
    return comp['agent']
