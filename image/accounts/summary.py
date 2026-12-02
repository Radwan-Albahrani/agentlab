"""/api/summary: what the hub shows on this agent's card (the shape is a contract with hub/)."""

import json
import os

import connectors
import docket
import onboarding
import signin
from util import AGENT_ID, AGENT_OWNER, active, browser_up

CGROUP = '/sys/fs/cgroup'
THROTTLE_STATUS = '/home/agent/.local/state/agent-throttle/status.json'  # written by the host throttle broker
T3_UPDATE = '/home/agent/.config/agent/t3-update.json'  # written by agent-updater while a new T3 waits
MB = 2**20


def heavy_jobs():
    try:
        with open(THROTTLE_STATUS) as f:
            status = json.load(f)
    except (OSError, ValueError):
        return [], []
    return status.get('running', []), status.get('waiting', [])


def _own_cgroup():
    """Our cgroup's folder: the container's root (its own cgroup namespace), or the host agent's systemd unit."""
    try:
        with open('/proc/self/cgroup') as f:
            rel = next(line.split('::', 1)[1].strip() for line in f if line.startswith('0::'))
    except (OSError, StopIteration):
        return CGROUP
    here = os.path.normpath(os.path.join(CGROUP, rel.lstrip('/')))
    while here != CGROUP and not os.path.exists(os.path.join(here, 'memory.current')):
        here = os.path.dirname(here)
    return here


def _read(name, folder):
    with open(os.path.join(folder, name)) as f:
        return f.read()


def _total_mb():
    try:
        with open('/proc/meminfo') as f:
            return next(int(line.split()[1]) // 1024 for line in f if line.startswith('MemTotal:'))
    except (OSError, ValueError, StopIteration):
        return None


def memory():
    """-> (used MB without file cache, limit MB or None); no limit (the host agent) is the machine's memory."""
    folder = _own_cgroup()
    try:
        stat = dict(line.split() for line in _read('memory.stat', folder).splitlines())
        current = int(_read('memory.current', folder))
        used = current - int(stat.get('active_file', 0)) - int(stat.get('inactive_file', 0))
        limit = _read('memory.max', folder).strip()
    except (OSError, ValueError):
        return None, None
    return used // MB, int(limit) // MB if limit.isdigit() else _total_mb()


def resources():
    used, limit = memory()
    running, waiting = heavy_jobs()
    return {'usedMB': used, 'limitMB': limit, 'running': running, 'waiting': waiting, 'paused': 0}


def t3_update():
    """{installed, running, since} while a newer T3 waits for a restart, else None."""
    try:
        with open(T3_UPDATE) as f:
            w = json.load(f)
        return {'installed': str(w['installed']), 'running': str(w['running']), 'since': float(w['since'])}
    except (OSError, ValueError, KeyError, TypeError):
        return None


def summary():
    accounts = {}
    for flow in signin.FLOWS:
        ok, detail = signin.status(flow)
        accounts[flow] = {'signedIn': ok, 'detail': detail, 'active': active(flow)}
    conns = {
        k: {'name': s['name'], 'added': s['added'], 'signedIn': s['added'] and connectors.signed_in(k)}
        for k, s in connectors.servers().items()
    }
    return {
        'agent': AGENT_ID,
        'owner': AGENT_OWNER,
        'accounts': accounts,
        'connectors': conns,
        'onboarded': onboarding.state()['done'],
        'resources': resources(),
        'browserUp': browser_up(),
        't3Update': t3_update(),
        'docket': docket.counts(),  # numbers only: anyone who sees the agent may see how much is on its Docket
    }
