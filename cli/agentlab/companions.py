"""Companions: <data>/state/companions.json is the source of truth; cluster.toml [[companions]] only seeds it once."""

import datetime
import functools
import os
import shutil
from collections.abc import Sequence

from . import apply, config, deploy, names, render
from .config import Cluster, CompanionCfg
from .util import Failed, Needs, Plan, need_root, run, say, stamp


def create(
    config_path: str, agent_id: str, name: str, display_name: str = '', apps: Sequence[str] = ('slack',)
) -> dict[str, str]:
    need_root('agentctl companion create')
    cfg = config.load(config_path)
    config.agent(cfg, agent_id)
    policy = cfg['companion_policy']
    if not policy['self_service']:
        raise Needs('agents may not create companions here ([companion_policy] self_service = false): ask an admin')
    if not names.COMPANION_NAME.match(name) or name in names.RESERVED:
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
    config.persist_seeds(cfg)
    state = config.load_state(cfg['data'])
    state['companions'].append(
        {
            'name': name,
            'display_name': (display_name or name)[:60],
            'apps': checked,
            'agent': agent_id,
            'created_at': stamp(utc=True),
        }
    )
    config.save_state(cfg['data'], state)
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
    config.persist_seeds(cfg)
    if not add and app == 'whatsapp':
        unlink_whatsapp(cfg, comp, Plan(False))
    state = config.load_state(cfg['data'])
    for entry in state['companions']:
        if entry.get('name') == name:
            entry['apps'] = apps
            entry.pop('app', None)
            entry.pop('kind', None)
    config.save_state(cfg['data'], state)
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
    config.persist_seeds(cfg)
    plan = Plan(False)
    if 'whatsapp' in comp['apps']:
        unlink_whatsapp(cfg, comp, plan)
    deploy.remove(cfg, f'agentlab-companion-{name}', plan)
    state = config.load_state(cfg['data'])
    state['companions'] = [e for e in state['companions'] if e.get('name') != name]
    config.save_state(cfg['data'], state)
    _archive(f'{cfg["data"]}/companions', name, plan)
    apply.apply(config.load(config_path), config_path, only=set())
    say(f'companion {name} removed; its code stays in {render.companion_checkout(cfg, comp)}')
    return {'companion': name, 'agent': agent_id}


def _archive(folder: str, name: str, plan: Plan) -> None:
    """Move <folder>/<name> to <folder>/.removed/<name>-<date>, kept like every removed companion's data."""
    src = f'{folder}/{name}'
    if os.path.isdir(src):
        base = f'{folder}/.removed/{name}-{datetime.date.today().isoformat()}'
        dest, n = base, 1
        while os.path.exists(dest):
            n += 1
            dest = f'{base}-{n}'
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        plan.do(f'archive {src} to {dest}', fn=lambda: shutil.move(src, dest))


# Run in its bridge: the password comes from the bridge's own .env, so it is never on a command line on the host.
LOGOUT = (
    'wget -qO- --header "Authorization: Basic $(sed -n "s/^APP_BASIC_AUTH=//p" /app/.env | tr -d "\\n" | base64)"'
    ' --header "X-Device-Id: $1" http://127.0.0.1:3000/app/logout'
)


def unlink_whatsapp(cfg: Cluster, comp: CompanionCfg, plan: Plan) -> None:
    """Taking WhatsApp off a companion: its bridge logs the device out (so the phone's Linked devices drops it; best
    effort, the bridge may be down), then the session is archived next to removed companions' data."""
    for cid in deploy.containers(cfg, f'agentlab-companion-{comp["name"]}', 'whatsapp'):
        cmd = ['docker', 'exec', cid, 'sh', '-c', LOGOUT, 'logout', comp['name']]
        plan.do(f'unlink {comp["name"]} from the WhatsApp account', fn=functools.partial(run, cmd, check=False))
    _archive(os.path.dirname(render.whatsapp_data(cfg, comp)), comp['name'], plan)


def owner_of(cfg: Cluster, name: str) -> str:
    comp = next((c for c in cfg['companions'] if c['name'] == name), None)
    if not comp:
        raise Failed(f'no companion {name}')
    return comp['agent']
