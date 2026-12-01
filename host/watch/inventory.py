"""Stack/container inventory for the hub, and re-joins/isolates networks that Compose or Coolify recreations undo."""

import json
import os
import time
from collections.abc import Iterable, Sequence
from typing import TypedDict

import cluster

from . import host, store
from .settings import COMPOSE_DIR

PROJECT, SERVICE = 'com.docker.compose.project', 'com.docker.compose.service'
COOLIFY_PROJECT = 'coolify.projectName'  # Coolify's Compose project is the uuid; this label holds the name
CHECK = 'agentlab.check'  # on the short-lived containers of scripts/check.sh and hub/test.sh: never a stack's


class Stack(TypedDict):
    id: str  # Compose project name
    uuid: str
    file: str


def stacks(root: str = COMPOSE_DIR) -> list[Stack]:
    """[{id, uuid, file}] sorted by id; uuid is the Coolify service uuid, else ''."""
    out: list[Stack] = []
    for name in sorted(os.listdir(root)) if os.path.isdir(root) else []:
        file = os.path.join(root, name, 'docker-compose.yml')
        if not os.path.isfile(file):
            continue
        try:
            with open(os.path.join(root, name, '.coolify-service-uuid')) as f:
                uuid = f.read().strip()
        except OSError:
            uuid = ''
        out.append({'id': name, 'uuid': uuid, 'file': file})
    return out


def labels(text: str | None) -> dict[str, str]:
    return dict(part.split('=', 1) for part in (text or '').split(',') if '=' in part)


def tag(ps_lines: list[str], stack_list: list[Stack], extra: Sequence[str] = ()) -> list[store.Container]:
    """containers.json rows from `docker ps` JSON lines; `extra` is [hub] extra_stacks (Compose or Coolify project names)."""
    by_project = {s['id']: s['id'] for s in stack_list} | {s['uuid']: s['id'] for s in stack_list if s['uuid']}
    by_project |= {p: p for p in extra}
    rows: list[store.Container] = []
    for line in ps_lines:
        try:
            c = json.loads(line)
        except ValueError:
            continue
        name, lab = c.get('Names', ''), labels(c.get('Labels'))
        if CHECK in lab:
            continue
        stack = by_project.get(lab.get(PROJECT, ''), '')
        if not stack and lab.get(COOLIFY_PROJECT) in extra:
            stack = lab[COOLIFY_PROJECT]
        if not stack and name.startswith('coolify'):
            stack = 'coolify'
        rows.append(
            {
                'name': name,
                'service': lab.get(SERVICE, name) if stack and stack != 'coolify' else name,
                'stack': stack,
                'state': c.get('State'),
                'status': c.get('Status'),
                'image': c.get('Image'),
                'created': c.get('CreatedAt'),
            }
        )
    return rows


def keep_connected(rows: list[store.Container]) -> None:
    nets = [f'agentlab-{a["id"]}' for a in cluster.load().get('agents') or []]
    for r in rows:
        if r['stack'] != 'agentlab-core' or r['service'] not in ('edge', 'gate', 'hub') or r['state'] != 'running':
            continue
        _, out = host.run(['docker', 'inspect', '-f', '{{json .NetworkSettings.Networks}}', r['name']])
        try:
            joined = json.loads(out or '{}')
        except ValueError:
            continue
        for net in nets:
            if net not in joined:
                alias = ['--alias', r['service']] if r['service'] != 'edge' else []
                rc, msg = host.run(['docker', 'network', 'connect', *alias, net, r['name']])
                agent = net.removeprefix('agentlab-')
                store.event(
                    'network',
                    f'{r["service"].capitalize()} reconnected to the {agent} agent',
                    'Restarting it drops the link to each agent; without it the agent would be unreachable.'
                    if rc == 0
                    else f'Could not reconnect: {msg[-200:]}',
                    ok=rc == 0,
                )


def extra_networks(networks: Iterable[str], agent_id: str) -> list[str]:
    """Networks besides agentlab-<id>; the firewall only knows the agent's address there."""
    return sorted(n for n in networks if n != f'agentlab-{agent_id}')


def keep_isolated(rows: list[store.Container]) -> None:
    for r in rows:
        if not r['stack'].startswith('agentlab-agent-') or r['service'] != 'agent' or r['state'] != 'running':
            continue
        _, out = host.run(['docker', 'inspect', '-f', '{{json .NetworkSettings.Networks}}', r['name']])
        try:
            joined = json.loads(out or '{}')
        except ValueError:
            continue
        agent = r['stack'].removeprefix('agentlab-agent-')
        for net in extra_networks(joined, agent):
            rc, msg = host.run(['docker', 'network', 'disconnect', net, r['name']])
            store.event(
                'network',
                f'{agent} agent isolated again after a deploy',
                f'Coolify adds every container it deploys to a network of its own ({net}); taken off it, so the agent '
                'reaches only what its own network allows.'
                if rc == 0
                else f'Could not take it off {net}: {msg[-200:]}',
                ok=rc == 0,
            )


def check(_state: store.State) -> None:
    stack_list = stacks()
    _, out = host.run(['docker', 'ps', '-a', '--format', '{{json .}}'])
    rows = tag(out.splitlines(), stack_list, (cluster.load().get('hub') or cluster.Hub()).get('extra_stacks') or [])
    store.dump(
        'containers.json',
        {'at': time.time(), 'items': rows, 'stacks': [{'id': s['id'], 'uuid': s['uuid']} for s in stack_list]},
    )
    keep_connected(rows)
    keep_isolated(rows)
