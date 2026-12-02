"""Stacks grouped by agent: its own stack (agentlab-agent-<id>) plus its companions' (agentlab-companion-<name>)."""

import re
from collections.abc import Iterable
from typing import Any, Literal

import cluster
import scope
import store

AGENT_STACK, COMPANION_STACK = 'agentlab-agent-', 'agentlab-companion-'
STACK_LABELS = {'agentlab-core': 'Core · edge, gate, hub', 'coolify': 'Coolify', 'other': 'Other containers'}


def known(sid: str) -> bool:
    """agentlab's own stacks and cluster.json's extra ones; anything else stays off the page."""
    return sid in STACK_LABELS or bool(domain_of(sid)[0]) or sid in cluster.extra_stacks()


def domain_of(sid: str | None) -> tuple[str | None, str | None]:
    """(agent id, role): role is 'agent' for the agent's own stack, else the companion's name; (None, None) outside."""
    sid = sid or ''
    if sid.startswith(AGENT_STACK) and sid[len(AGENT_STACK) :] in cluster.agents():
        return sid[len(AGENT_STACK) :], 'agent'
    if sid.startswith(COMPANION_STACK):
        name = sid[len(COMPANION_STACK) :]
        owner = cluster.companions().get(name)
        if owner:
            return owner, name
    return None, None


def stack_label(sid: str) -> str:
    if sid in STACK_LABELS:
        return STACK_LABELS[sid]
    agent, role = domain_of(sid)
    if agent and role:
        return f'{agent} agent' if role == 'agent' else f'{cluster.display_name(role)} · {agent} companion'
    return sid


def healthy(r: dict[str, Any]) -> bool:
    return r['state'] == 'running' and 'unhealthy' not in (r.get('status') or '')


def container_names() -> set[str]:
    """Containers the page may restart or read logs of: those of known stacks."""
    return {r['name'] for r in store.watch.containers().get('items') or [] if known(r.get('stack') or 'other')}


def by_stack() -> dict[str, list[dict[str, Any]]]:
    groups: dict[str, list[dict[str, Any]]] = {}
    for r in store.watch.containers().get('items') or []:
        sid = r.get('stack') or 'other'
        if known(sid):
            groups.setdefault(sid, []).append(r)
    return {k: sorted(v, key=lambda r: r['service']) for k, v in groups.items()}


def by_domain(stack_ids: Iterable[str]) -> list[tuple[str | None, list[str]]]:
    """[(agent id or None, [stack ids])]: each visible agent's stacks, then the rest."""
    out: list[tuple[str | None, list[str]]] = []
    for a in cluster.ids():
        mine = sorted((s for s in stack_ids if domain_of(s)[0] == a), key=lambda s: domain_of(s)[1] != 'agent')
        if mine and scope.shown(f'profile.{a}'):
            out.append((a, mine))
    rest = sorted((s for s in stack_ids if not domain_of(s)[0]), key=_rest_order)
    return out + ([(None, rest)] if rest else [])


def _rest_order(sid: str) -> tuple[int, int, str]:
    extra = cluster.extra_stacks()
    if sid in STACK_LABELS:
        return 0, list(STACK_LABELS).index(sid), sid
    return 1, extra.index(sid) if sid in extra else len(extra), sid


UP = re.compile(r'Up (\d+|an?|about an?|less than an?) (second|minute|hour|day|week)', re.IGNORECASE)
UNIT = {'second': 1, 'minute': 60, 'hour': 3600, 'day': 86400, 'week': 7 * 86400}
AGENT_GRACE = 90  # s after an agent's container (re)starts in which not answering yet reads "starting"
AgentState = Literal['online', 'starting', 'not answering', 'offline']


def uptime(r: dict[str, Any]) -> float | None:
    """How long a running container has been up, from Docker's "Up 5 minutes" (None when it is not running)."""
    up = UP.match(str(r.get('status') or '')) if r.get('state') == 'running' else None
    if not up:
        return None
    return (int(up[1]) if up[1].isdigit() else 1) * UNIT[up[2].lower()]


def agent_state(agent_id: str, items: list[dict[str, Any]], answers: bool) -> AgentState:
    """One answer for every screen: online is its container up AND the agent answering; starting while its container
    (re)starts or for AGENT_GRACE after; not answering when it is up but silent past that; offline when nothing runs."""
    if answers:
        return 'online'
    mine = [r for r in items if r.get('stack') == f'{AGENT_STACK}{agent_id}']
    up = [u for u in (uptime(r) for r in mine if healthy(r)) if u is not None]
    if any(r['state'] in ('restarting', 'created') for r in mine) or (up and min(up) < AGENT_GRACE):
        return 'starting'
    return 'not answering' if any(healthy(r) for r in mine) else 'offline'


def container(r: dict[str, Any]) -> dict[str, Any]:
    return {
        'name': r['name'],
        'service': r['service'],
        'state': r['state'],
        'status': r.get('status') or r['state'],
        'image': r.get('image') or '',
        'healthy': healthy(r),
    }


def stack(sid: str, items: list[dict[str, Any]]) -> dict[str, Any]:
    agent, role = domain_of(sid)
    return {
        'id': sid,
        'label': stack_label(sid),
        'profile': agent,
        'role': role,
        'containers': [container(r) for r in items],
    }
