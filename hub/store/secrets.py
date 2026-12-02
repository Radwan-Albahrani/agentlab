"""<data>/secrets (/secrets), each companion's companions/<name>/, the optional extra/ host folder, and their maps."""

import json
import os
import re
from pathlib import Path
from typing import Any

import cluster

from . import watch
from .files import keep_version, read_json, read_version, versions, write_in_place

SECRETS = os.environ.get('SECRETS_DIR', '/secrets')
MAP = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'secrets-map.json')
EXTRA = os.environ.get('HUB_EXTRA_SECRETS', '')
EXTRA_MAP = os.environ.get('HUB_EXTRA_SECRETS_MAP', '')
EXTRA_LABEL = os.environ.get('HUB_EXTRA_SECRETS_LABEL', '') or 'Other secrets'
EXTRA_PREFIX = 'extra/'
VERSIONS_KEPT = 5
COMPANION_UID = 1000  # the companion containers' user (agentctl's render.py), who reads its secrets
FILE_OK = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$')


def _folders() -> list[str]:
    """Secret folders as name prefixes: '', companions/<name>/ and extra/."""
    return ['', *(f'companions/{n}/' for n in cluster.companions()), *([EXTRA_PREFIX] if EXTRA else [])]


def _root(folder: str) -> tuple[str, str]:
    """(directory on disk, prefix inside it) for one of _folders()."""
    return (EXTRA, '') if folder == EXTRA_PREFIX else (SECRETS, folder)


def _path(name: str) -> str:
    folder, _, file = (name or '').rpartition('/')
    folder += '/' if folder else ''
    if folder not in _folders() or not FILE_OK.match(file):
        raise ValueError('Use letters, digits, dots, dashes or underscores (in companions/<name>/ for a companion).')
    root, inner = _root(folder)
    return os.path.join(root, inner + file)


def _versions_root(name: str) -> str:
    return os.path.join(EXTRA if EXTRA and name.startswith(EXTRA_PREFIX) else SECRETS, '.versions')


def _versions_folder(name: str) -> str:
    if EXTRA and name.startswith(EXTRA_PREFIX):
        return os.path.join(_versions_root(name), name[len(EXTRA_PREFIX) :])
    return os.path.join(_versions_root(name), name)


def _keep_version(name: str) -> None:
    """The current value kept as a version; .versions is created root's alone (0700), like the secrets."""
    os.makedirs(_versions_root(name), mode=0o700, exist_ok=True)
    keep_version(_path(name), _versions_folder(name), VERSIONS_KEPT)


def _expand(value: Any, name: str) -> Any:
    if isinstance(value, str):
        return value.replace('{companion}', name).replace('Companion', cluster.display_name(name))
    if isinstance(value, list):
        return [_expand(v, name) for v in value]
    if isinstance(value, dict):
        return {k: _expand(v, name) for k, v in value.items()}
    return value


def _apps(info: dict[str, Any]) -> list[str]:
    """The companions a {companion} entry applies to: all, or those of its "companion_apps" (e.g. Slack's app token)."""
    only = info.get('companion_apps')
    return [n for n in cluster.companions() if only is None or set(only) & set(cluster.apps(n))]


def companion_groups() -> dict[str, str]:
    """{file: group} of each secret a companion's owner sets, whatever its apps: what it connects the companion to (a
    chat app's own are named after the app, as store.companions.APPS)."""
    prefix = 'companions/{companion}/'
    return {
        k[len(prefix) :]: v['group'] for k, v in read_json(MAP, {}).items() if k.startswith(prefix) and 'group' in v
    }


def missing_required(name: str, app: str) -> list[str]:
    """The files a companion can't run `app` without (the map's required entries of that app) that are unset."""
    prefix = 'companions/{companion}/'
    files = [
        k[len(prefix) :]
        for k, v in read_json(MAP, {}).items()
        if k.startswith(prefix) and v.get('required') and app in (v.get('companion_apps') or ())
    ]
    out = []
    for file in files:
        try:
            unset = not Path(_path(f'companions/{name}/{file}')).read_text(encoding='utf-8').strip()
        except OSError, ValueError:  # missing, or a companion the cluster doesn't list
            unset = True
        if unset:
            out.append(file)
    return out


def secrets_map() -> dict[str, Any]:
    """{file name: what it is}, with {companion} entries expanded per companion."""
    out: dict[str, Any] = {}
    for key, info in read_json(MAP, {}).items():
        if key == '_about':
            continue
        if '{companion}' in key:
            entry = {k: v for k, v in info.items() if k != 'companion_apps'}
            out |= {key.replace('{companion}', n): _expand(entry, n) for n in _apps(info)}
        else:
            out[key] = info
    if EXTRA and EXTRA_MAP:
        out |= {EXTRA_PREFIX + k: v for k, v in read_json(EXTRA_MAP, {}).items() if k != '_about' and '/' not in k}
    return out


def all_secrets() -> list[dict[str, Any]]:
    described = secrets_map()
    out: list[dict[str, Any]] = []
    names: list[str] = []
    for folder in _folders():
        root, inner = _root(folder)
        try:
            names += [folder + f for f in sorted(os.listdir(os.path.join(root, inner)))]
        except OSError:
            continue
    for name in names:
        if not FILE_OK.match(name.rpartition('/')[2]):
            continue
        path = _path(name)
        if not os.path.isfile(path):
            continue
        info = described.get(name, {})
        out.append(
            {
                'name': name,
                **{k: info.get(k, '') for k in ('label', 'note', 'about', 'how')},
                'used_by': info.get('used_by', []),
                'apply': info.get('apply', []),
                'modified': os.path.getmtime(path),
                'versions': len(secret_versions(name)),
                'known': name in described,
                'group': EXTRA_LABEL if EXTRA and name.startswith(EXTRA_PREFIX) else '',
            }
        )
    return out


def value(name: str) -> str:
    return Path(_path(name)).read_text(encoding='utf-8', errors='replace')


def secret_versions(name: str) -> list[str]:
    return versions(_versions_folder(name))


def save(name: str, text: str, create: bool = False) -> bool:
    """Write a secret, keeping the old value as a version; False when nothing changed."""
    path = _path(name)
    exists = os.path.isfile(path)
    if create and os.path.exists(path):
        raise ValueError(f'{name} already exists.')
    if not create and not exists:
        raise ValueError(f'{name} does not exist.')
    if name.endswith('.json'):
        json.loads(text)
    if exists and value(name) == text:
        return False
    _keep_version(name)
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    if exists:
        write_in_place(path, text)  # same inode, owner and mode: containers bind-mount the file
    else:
        _create(path, text, COMPANION_UID if name.startswith('companions/') else None)
    return True


def _create(path: str, text: str, owner: int | None) -> None:
    """A new secret, private from the start: 0600, and the companion's own when it is a companion's."""
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with open(fd, 'w', encoding='utf-8', newline='') as f:
        if owner is not None:
            os.fchown(fd, owner, owner)
        f.write(text)


def delete(name: str) -> None:
    _keep_version(name)
    os.remove(_path(name))


def restore(name: str, version: str) -> bool:
    text = read_version(_versions_folder(name), version)
    return save(name, text, create=not os.path.isfile(_path(name)))


def events(limit: int = 60) -> list[dict[str, Any]]:
    return watch.events({'secret'}, limit)
