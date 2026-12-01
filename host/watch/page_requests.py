"""The hub's buttons: requests/<action>~<target> files; checks here keep a bad name off a command line."""

import os
import re
from collections.abc import Callable
from typing import Literal, TypeGuard, get_args

import cluster
import names

from . import host, secrets, storage, store
from .settings import AGENTCTL, LOG_TAIL_LINES

Action = Literal['rescan', 'cleanup', 'restart', 'logs', 'deploy', 'remove', 'connect', 'disconnect']
ACTIONS: tuple[Action, ...] = get_args(Action)
STACK = re.compile(r'^agentlab-[a-z0-9-]+$')


def _is_action(name: str) -> TypeGuard[Action]:
    return name in ACTIONS


def parse(filename: str) -> tuple[Action, str] | None:
    action, _, target = filename.partition('~')
    if not _is_action(action):
        return None
    return action, target


def allowed(action: Action, target: str, containers: dict[str, store.Container]) -> bool:
    if action in ('restart', 'logs'):
        known = containers.get(target)
        return known is not None and bool(known['stack']) and (action == 'logs' or known['stack'] != 'coolify')
    if action == 'deploy':
        return bool(STACK.match(target))
    if action in ('remove', 'connect', 'disconnect'):
        return _companion(target, with_app=action != 'remove')
    return True


def _companion(target: str, with_app: bool) -> bool:
    """companion~<name> (connect, disconnect: companion~<name>~<chat app>) naming one of the cluster's companions."""
    parts = target.split('~')
    if len(parts) != (3 if with_app else 2) or parts[0] != 'companion' or not names.COMPANION_NAME.match(parts[1]):
        return False
    if with_app and parts[2] not in secrets.chat_apps():
        return False
    return any(c.get('name') == parts[1] for c in cluster.load().get('companions') or [])


def _rescan(_target: str, _container: store.Container | None) -> None:
    storage.start_scan()
    store.event('scan', 'Storage rescan requested from the hub')


def _cleanup(_target: str, _container: store.Container | None) -> None:
    rc, out = host.start_unit('agentlab-janitor.service')
    store.event('cleanup', 'Cleanup started from the hub', '' if rc == 0 else out, ok=rc == 0)


def _restart(target: str, container: store.Container | None) -> None:
    rc, out = host.run(['docker', 'restart', target])
    service = container['service'] if container else target  # allowed() saw the container
    store.event('restart', f'{service} restarted from the hub', '' if rc == 0 else out[-200:], ok=rc == 0)


def _logs(target: str, _container: store.Container | None) -> None:
    _, out = host.run(['docker', 'logs', '--tail', str(LOG_TAIL_LINES), '--timestamps', target])
    os.makedirs(store.path('logs'), exist_ok=True)
    with open(store.path('logs', target + '.txt'), 'w') as f:
        f.write(out[-200_000:])


def _deploy(target: str, _container: store.Container | None) -> None:
    rc, out = host.run(['python3', AGENTCTL, 'apply', '--stack', target], timeout=1800)
    store.event('deploy', f'{target} deployed' if rc == 0 else f'{target} deploy failed', out[-400:], ok=rc == 0)


def _remove(target: str, _container: store.Container | None) -> None:
    name = target.split('~', 1)[1]
    rc, out = host.run(['python3', AGENTCTL, 'companion', 'remove', '-', name], timeout=600)
    store.event(
        'companion', f'{name} removed from the hub' if rc == 0 else f'removing {name} failed', out[-400:], ok=rc == 0
    )


def _channel(action: Literal['connect', 'disconnect'], target: str) -> None:
    """Add a chat app to a companion, or take one off: agentctl edits its config and redeploys only that companion."""
    _, name, app = target.split('~')
    agent = next((c.get('agent', '') for c in cluster.load().get('companions') or [] if c.get('name') == name), '')
    rc, out = host.run(['python3', AGENTCTL, 'companion', action, agent, name, app], timeout=900)
    done = f'{app.capitalize()} {"added to" if action == "connect" else "taken off"} {name}'
    store.event('companion', done if rc == 0 else f'{done}: failed', out[-400:], ok=rc == 0)


def _connect(target: str, _container: store.Container | None) -> None:
    _channel('connect', target)


def _disconnect(target: str, _container: store.Container | None) -> None:
    _channel('disconnect', target)


HANDLERS: dict[Action, Callable[[str, store.Container | None], None]] = {
    'rescan': _rescan,
    'cleanup': _cleanup,
    'restart': _restart,
    'logs': _logs,
    'deploy': _deploy,
    'remove': _remove,
    'connect': _connect,
    'disconnect': _disconnect,
}


def handle_pending() -> None:
    folder = store.path('requests')
    os.makedirs(folder, exist_ok=True)
    pending = sorted(os.listdir(folder))
    if not pending:
        return
    rows: list[store.Container] = store.load('containers.json', {}).get('items') or []
    containers = {c['name']: c for c in rows}
    for filename in pending:
        os.remove(os.path.join(folder, filename))
        request = parse(filename)
        if request and allowed(*request, containers):
            action, target = request
            HANDLERS[action](target, containers.get(target))
