"""Gateway rules (Zero Trust → Traffic policies) that fit agentlab into an account that already has its own setup.

One promise, whatever the account's own rules say: agentlab's people reach agentlab's names, an Allow ahead of every
other rule (Gateway stops at the first match). What else they reach is the account's own rules' call, as for anyone
else in it; agentlab never changes those rules, it only moves them down when there's no room ahead of them.

This module plans the rules; cloudflare.Setup reads and writes them (gateway_rules, drop_gateway_rules)."""

import hashlib
import json
from collections.abc import Collection, Iterable
from typing import NamedTuple, TypedDict

from . import config, render
from .config import Cluster
from .util import Json


class Wanted(NamedTuple):
    """One of agentlab's Gateway rules, as `wanted` lists them."""

    suffix: str
    filters: list[str]
    action: str
    traffic: str
    identity: str


class RuleSpec(TypedDict):
    """What a rule matches and does; its hash is stamped into the description."""

    filters: list[str]
    action: str
    traffic: str
    identity: str


class Rule(RuleSpec):
    name: str
    description: str
    enabled: bool
    precedence: int


class Seen(TypedDict):
    rules: int  # the account's own rules


def _set(values: Iterable[str]) -> str:
    return '{' + ' '.join(json.dumps(v) for v in values) + '}'


def _who(emails: Collection[str], domains: Collection[str]) -> str:
    parts = [f'identity.email in {_set(sorted(emails))}'] if emails else []
    parts += [f'identity.email matches {json.dumps(".*@" + d.replace(".", "[.]") + "$")}' for d in sorted(domains)]
    return ' or '.join(parts)


def wanted(cfg: Cluster) -> list[Wanted]:
    """[(suffix, filters, action, traffic, identity)] in the order they run. Gateway's network rules see the address
    a private hostname resolves to inside the tunnel (the edge's)."""
    emails = {e.lower() for e in cfg_people(cfg)}
    domains = {d.lower() for d in cfg['auth']['allow_domains']}
    out: list[Wanted] = []
    if config.private_network(cfg):
        edge = f'net.dst.ip == {render.EDGE_IP} and net.dst.port in {{80 443}}'
        out.append(Wanted('allow', ['l4'], 'allow', edge, _who(emails, domains)))
    return out


def cfg_people(cfg: Cluster) -> list[str]:
    return render.people(cfg)


def stamp(spec: RuleSpec) -> str:
    """The rule spec's hash, stamped into its description: a rule whose stamp differs is updated."""
    return hashlib.sha256(json.dumps(spec, sort_keys=True).encode()).hexdigest()[:12]


# What a rule PUT carries; everything else Cloudflare returns (id, timestamps, version...) is its own bookkeeping.
RULE_FIELDS = (
    'name',
    'description',
    'action',
    'enabled',
    'filters',
    'traffic',
    'identity',
    'device_posture',
    'rule_settings',
    'schedule',
    'expiration',
    'precedence',
)


def places(theirs: list[Json], n: int) -> tuple[list[int], list[tuple[Json, int]]]:
    """(n precedences for agentlab's network rules, [(rule, new precedence)] for the account's network rules to move).
    Network and HTTP rules run in separate orders, so only the account's network rules matter for where agentlab's
    go: the n highest free numbers below its first one. Numbers are unique across all rules, so HTTP and DNS rules'
    numbers are only avoided. With no room there, agentlab's take the lowest free numbers and the account's network
    rules in the way move up past them, keeping their order (moves run last first, so none ever collide)."""
    if not n:
        return [], []
    held: dict[int, Json] = {r['precedence']: r for r in theirs if isinstance(r.get('precedence'), int)}
    network = sorted((r for r in held.values() if 'l4' in (r.get('filters') or [])), key=lambda r: r['precedence'])
    first = network[0]['precedence'] if network else max(held, default=0) + 1000
    below = [p for p in range(first - 1, -1, -1) if p not in held][:n]
    if len(below) == n:
        return sorted(below), []
    slots: list[int] = []
    p = 0
    while len(slots) < n:
        if p not in held:
            slots.append(p)
        p += 1
    moves: list[tuple[Json, int]] = []
    floor = slots[-1] + 1
    for r in network:
        if r['precedence'] >= floor:
            break
        to = floor
        while to in held and held[to] is not r and 'l4' not in (held[to].get('filters') or []):
            to += 1
        moves.append((r, to))
        floor = to + 1
    return slots, moves[::-1]


def spec_of(body: Rule) -> RuleSpec:
    return {
        'filters': body['filters'],
        'action': body['action'],
        'traffic': body['traffic'],
        'identity': body['identity'],
    }
