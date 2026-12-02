"""Who is asking: the edge's X-Agentlab-User, backed by the gate's proof (X-Agentlab-Proof). The gate alone checks the
sign-in itself (an Access token, an OIDC session, Tailscale's or tinyauth's header); the hub only checks the proof."""

import os
from typing import Protocol

import cluster
import proof
import scope

GATE_KEY = os.environ.get('HUB_GATE_KEY', '/secrets/gate/session.key')
MODES = ('cloudflare-access', 'tailscale', 'tinyauth')


class Headers(Protocol):
    """A request's headers: http.client.HTTPMessage, or a dict in tests."""

    def get(self, name: str, /) -> str | None: ...


class DeniedError(Exception):
    pass


def proof_ok(headers: Headers, user: str, now: float | None = None) -> bool:
    """Whether X-Agentlab-Proof is the gate's signature over this answer; no session key proves nothing."""
    try:
        with open(GATE_KEY, encoding='utf-8') as f:
            key = proof.key_bytes(f.read())
    except OSError:
        return False
    admin, agent = headers.get('X-Agentlab-Admin') or '', headers.get('X-Agentlab-Agent') or ''
    return proof.check(key, headers.get('X-Agentlab-Proof') or '', user, admin, agent, now)


def viewer(headers: Headers) -> scope.Viewer:
    """Who is asking (scope.Viewer), or raises DeniedError; the edge strips client copies of X-Agentlab-User."""
    conf = cluster.auth()
    mode = conf.get('mode')
    user = (headers.get('X-Agentlab-User') or '').strip().lower()
    published = os.environ.get('HUB_PUBLISHED_OWNER', '').strip().lower()
    if not user and published:
        # Hub on a host port (one-person cluster): no edge, so no identity headers; agentctl sets this only then.
        return scope.of(published, admin=True)
    if mode == 'none':
        if os.environ.get('HUB_ALLOW_NONE') != '1':
            raise DeniedError('auth.mode is "none" but HUB_ALLOW_NONE is not set')
        return scope.of(user) if user else scope.ADMIN
    if mode not in MODES:
        raise DeniedError('sign-in is not configured')
    if not user:
        raise DeniedError('not signed in')
    if not proof_ok(headers, user):
        raise DeniedError('the sign-in does not match')
    who = scope.of(user)
    if not who.admin and not who.agents:
        raise DeniedError(f'{user} has no agent here')
    return who
