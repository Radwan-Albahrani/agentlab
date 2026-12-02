"""Fake Accounts app (/<agent id>/api/...) and watcher log answerer: python3 fake_agent.py [port] [watch folder]."""

import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import urlparse

import fake_docket

Json = dict[str, Any]
NOW: float | None = None  # the unit tests pin it to fixtures.NOW, so the golden screens never drift by a second


def flow(key: str, name: str, signed_in: bool = True) -> Json:
    return {
        'key': key,
        'name': name,
        'hint': f'Sign in to {name}.',
        'mode': 'default',
        'signedIn': signed_in,
        'detail': 'signed in as admin@example.com' if signed_in else '',
        'active': False,
        'url': '',
        'code': '',
        'done': False,
        'screen': '',
    }


ONBOARDED = {'admin'}
DEVICES = {
    'admin': [
        {
            'id': 's1',
            'label': 'iPhone',
            'ip': '203.0.113.7',
            'userAgent': 'T3 iOS',
            'created': '2026-11-01T09:00:00Z',
            'lastSeen': '2026-11-02T09:00:00Z',
            'expires': '2026-12-01T09:00:00Z',
            'connected': True,
        }
    ],
    'sara': [],
    'lab': [],
}


def _nudge(run: str, title: str, state: str, stopped_ago: float, resets_in: float | None) -> Json:
    now = time.time()
    resets = now + resets_in if resets_in is not None else None
    due = (resets or now - stopped_ago + 3600) + 60
    return {
        'run': run,
        'thread': f'thread-{run}',
        'title': title,
        'stopped': now - stopped_ago,
        'resets_at': resets,
        'due': due,
        'state': state,
        'at': now - 30 if state != 'scheduled' else now - stopped_ago,
        'tries': 0 if state == 'scheduled' else 1,
        'note': '',
        'by': 'schedule',
    }


NUDGES = {  # agent -> run -> nudge, as the agent's resumer keeps them (image/accounts/resumer.py)
    'admin': {
        'r1': _nudge('r1', 'Contractors self-serve: stage 1 orgs migration', 'scheduled', 1800, 3400),
        'r2': _nudge('r2', 'Weekly digest', 'sent', 9000, -120),
    },
}


def onboarding(agent: str) -> Json:
    signed = {'claude': True, 'codex': agent == 'admin'}
    ready = any(signed.values())
    steps = [
        {'id': 'claude', 'done': signed['claude'], 'optional': False},
        {'id': 'codex', 'done': signed['codex'], 'optional': False},
        {'id': 'connectors', 'done': True, 'optional': True},
        {'id': 'github', 'done': agent == 'admin', 'optional': True},
    ]
    return {'done': ready and agent in ONBOARDED, 'ready': ready, 'steps': steps}


PAIR_BODIES: list[Json] = []


def pair(agent: str, kind: str | None) -> Json:
    if kind == 'app' and agent != 'admin':
        return {
            'available': False,
            'reason': "The T3 app needs its own address for this agent (pair_domain), which this cluster doesn't have.",
        }
    host = 'agents.example.com' if kind == 'browser' else f'{agent}-t3.example.com'
    return {
        'available': True,
        'kind': kind,
        'url': f'https://{host}/pair#token=example-{kind}',
        'token': f'example-{kind}',
        'expires': '2030-01-01T00:10:00Z',
        'id': 'p1',
    }


def summary(agent: str) -> Json:
    browser = agent == 'admin'
    return {
        'agent': agent,
        'owner': 'sara@example.com' if agent == 'lab' else f'{agent}@example.com',
        'accounts': {
            'claude': {'signedIn': True, 'detail': 'Claude Max', 'active': False},
            'codex': {'signedIn': agent == 'admin', 'detail': '', 'active': False},
            'github': {'signedIn': agent == 'admin', 'detail': 'example-admin', 'active': False},
        },
        'connectors': {'linear': {'name': 'Linear', 'added': True, 'signedIn': True}},
        'onboarded': agent in ONBOARDED,
        'resources': {'usedMB': 3100, 'limitMB': 12288, 'running': ['bun test'], 'waiting': [], 'paused': 0},
        'browserUp': browser,
        't3Update': {'installed': '0.1.10', 'running': '0.1.9', 'since': (NOW or time.time()) - 7 * 3600}
        if agent == 'lab'
        else None,
        **({'docket': fake_docket.board(agent).counts()} if fake_docket.IN_SUMMARY else {}),
    }


def pool(agent: str) -> Json:
    """admin: two Claude accounts (one in use, one near its limit) and a Codex one needing a new sign-in."""
    soon = time.time() + 2 * 3600
    accounts = [
        {
            'name': 'work@example.com',
            'provider': 'claude',
            'disabled': False,
            'current': True,
            'problem': '',
            'resting': '',
            'windows': [
                {'label': '5 hours', 'used': 42.0, 'resetsAt': soon},
                {'label': 'Week', 'used': 61.5, 'resetsAt': soon + 3 * 86400},
            ],
        },
        {
            'name': 'side@example.com',
            'provider': 'claude',
            'disabled': False,
            'current': False,
            'problem': '',
            'resting': 'near its 5-hour limit',
            'windows': [{'label': '5 hours', 'used': 98.0, 'resetsAt': soon}],
        },
        {
            'name': 'me@example.com',
            'provider': 'codex',
            'disabled': False,
            'current': False,
            'problem': 'Upstream rejected its refresh token. Sign in again.',
            'resting': '',
            'windows': [],
        },
    ]
    flows = [flow('pool-claude', 'Claude'), flow('pool-codex', 'Codex')]
    for f in flows:
        f['signedIn'] = False
    return {
        'running': agent == 'admin',
        'routes': {'claude': agent == 'admin', 'codex': False},
        'accounts': accounts if agent == 'admin' else [],
        'flows': flows,
    }


def page(agent: str) -> Json:
    github = flow('github', 'GitHub', agent == 'admin')
    github['mcpReady'] = True
    return {
        'agent': agent,
        'owner': 'sara@example.com' if agent == 'lab' else f'{agent}@example.com',
        'notice': '',
        'keys': [{'label': 'Ctrl+C', 'value': 'stop'}],
        'ai': [flow('claude', 'Claude'), flow('codex', 'Codex', agent == 'admin')],
        'github': github,
        'connectors': [
            {'key': 'linear', 'name': 'Linear', 'what': 'Issues', 'added': True, 'custom': False, 'ready': True},
            {'key': 'notion', 'name': 'Notion', 'what': 'Docs', 'added': False, 'custom': False, 'ready': False},
        ],
        'pool': pool(agent),
        'devices': DEVICES.get(agent, []),
        'onboarding': onboarding(agent),
        'env': {'EXAMPLE_TOKEN': {'masked': 'exa…', 'length': 20}},
        'browserUp': agent == 'admin',
        'codeMode': False,
    }


class Handler(BaseHTTPRequestHandler):
    def reply(self, obj: Any, code: int = 200) -> None:
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def split(self) -> tuple[str, str]:
        _, agent, path = urlparse(self.path).path.split('/', 2)
        return agent, '/' + path

    def do_GET(self) -> None:
        agent, path = self.split()
        if path == '/api/summary':
            return self.reply(summary(agent))
        if path == '/api/page':
            return self.reply(page(agent))
        if path == '/api/env/value':
            return self.reply({'key': 'EXAMPLE_TOKEN', 'value': 'example-value'})
        if path == '/api/onboarding':
            return self.reply(onboarding(agent))
        if path == '/api/devices':
            return self.reply({'devices': DEVICES.get(agent, [])})
        if path == '/api/nudges':
            return self.reply({'nudges': list(NUDGES.get(agent, {}).values())})
        if path.startswith('/api/docket'):
            status, out = fake_docket.answer(agent, 'GET', path)
            return self.reply(out, status)
        return self.reply({'error': 'not found'}, 404)

    def body(self) -> Json:
        return json.loads(self.rfile.read(int(self.headers.get('Content-Length', 0) or 0)) or b'{}')

    def do_POST(self) -> None:
        agent, path = self.split()
        body = self.body()
        if path.startswith('/api/docket'):
            status, out = fake_docket.answer(agent, 'POST', path, body)
            return self.reply(out, status)
        if path == '/api/onboarding/finish':
            ONBOARDED.add(agent)
            return self.reply({'ok': True, 'error': None, **onboarding(agent)})
        if path == '/api/pair':
            PAIR_BODIES.append(body)
            return self.reply(pair(agent, body.get('kind')))
        if path == '/api/devices/revoke':
            DEVICES[agent] = [d for d in DEVICES.get(agent, []) if d['id'] != body.get('id')]
            return self.reply({'ok': True, 'error': None})
        if path == '/api/nudges/now':
            n = NUDGES.get(agent, {}).get(str(body.get('run', '')))
            if not n or n['state'] not in ('scheduled', 'failed'):
                return self.reply({'ok': False, 'error': 'nothing is waiting to be nudged there'}, 409)
            n.update({'state': 'sent', 'at': time.time(), 'by': 'hub', 'tries': n['tries'] + 1})
            return self.reply({'ok': True, 'error': None})
        if path.startswith('/api/env/'):
            return self.reply({'ok': True, 'errors': [], 'count': 1})
        return self.reply({'ok': True, 'error': None})

    def log_message(self, fmt: str, *args: Any) -> None:
        pass


def answer_logs(watch: str) -> None:
    """Answer logs~<container> requests like the host watcher."""
    folder = os.path.join(watch, 'requests')
    while True:
        for name in os.listdir(folder) if os.path.isdir(folder) else []:
            action, _, target = name.partition('~')
            if action == 'logs':
                os.makedirs(os.path.join(watch, 'logs'), exist_ok=True)
                with open(os.path.join(watch, 'logs', target + '.txt'), 'w') as f:
                    f.write(f'2026-11-02T10:00:00Z {target} started\n2026-11-02T10:00:01Z {target} ready\n')
                os.remove(os.path.join(folder, name))
        time.sleep(0.3)


if __name__ == '__main__':
    fake_docket.IN_SUMMARY = True
    if len(sys.argv) > 2:
        threading.Thread(target=answer_logs, args=(sys.argv[2],), daemon=True).start()
    ThreadingHTTPServer(('0.0.0.0', int(sys.argv[1]) if len(sys.argv) > 1 else 8791), Handler).serve_forever()
