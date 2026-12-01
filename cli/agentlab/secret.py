"""`agentctl secret set <name>`: value from stdin only, never argv, written to the file agentlab reads."""

import getpass
import json
import os
import re
import sys
from collections.abc import Callable, Sequence
from typing import TextIO, TypedDict

from .config import Cluster
from .util import AGENT_UID, OUT, REPO, Failed, need_root, say, write_atomic


class SecretRow(TypedDict):
    name: str
    about: str
    set: bool


class SavedSecret(TypedDict):
    name: str
    path: str


SECRETS_MAP = os.path.join(REPO, 'hub', 'secrets-map.json')  # the one registry of a companion's secret files
COMPANION = re.compile(r'^companion/([^/]+)/([^/]+)$')  # a hint's parts: whether the companion and the file exist


def known(cfg: Cluster) -> dict[str, tuple[str, str]]:
    """{name: (what it is, file)} for the secrets this cluster uses."""
    data = cfg['data']
    out = {
        'cloudflare-api': ('the Cloudflare API token', cfg['cloudflare']['api_token_file']),
        'coolify': ('the Coolify API token', cfg['coolify']['token_file']),
        'tailscale-authkey': (
            'a Tailscale auth key (signs this machine in without opening a browser)',
            f'{data}/secrets/tailscale-authkey',
        ),
        'tinyauth-google-id': ("the Google OAuth client's id (tinyauth)", cfg['tinyauth']['google_client_id_file']),
        'tinyauth-google-secret': (
            "the Google OAuth client's secret (tinyauth)",
            cfg['tinyauth']['google_client_secret_file'],
        ),
    }
    for c in cfg['companions']:
        for key in companion_keys(c['apps']):
            out[f'companion/{c["name"]}/{key}'] = (
                f"{c['display_name']}'s {key}",
                f'{data}/secrets/companions/{c["name"]}/{key}',
            )
    return out


def companion_keys(apps: Sequence[str]) -> tuple[str, ...]:
    """The secret files the owner of a companion running these apps sets: each app's own (secrets-map.json
    companion_apps), app by app, then the shared ones; in the map's order."""
    with open(SECRETS_MAP, encoding='utf-8') as f:
        described = json.load(f)
    prefix = 'companions/{companion}/'
    own = {k[len(prefix) :]: e for k, e in described.items() if k.startswith(prefix) and e.get('group')}
    per_app = [f for app in apps for f, e in own.items() if app in e.get('companion_apps', ())]
    shared = [f for f, e in own.items() if 'companion_apps' not in e]
    return tuple(per_app + shared)


def listing(cfg: Cluster) -> list[SecretRow]:
    return [
        {'name': name, 'about': about, 'set': os.path.isfile(path) and os.path.getsize(path) > 0}
        for name, (about, path) in known(cfg).items()
    ]


def read_value(about: str, stdin: TextIO | None = None, prompt: Callable[[str], str] = getpass.getpass) -> str:
    stdin = stdin or sys.stdin
    at_terminal = stdin.isatty() and not OUT.json
    value = (prompt(f'Paste {about} (hidden), then Enter: ') if at_terminal else stdin.read()).strip()
    if not value:
        raise Failed('no value given: pipe it in, e.g. `agentctl secret set cloudflare-api < token.txt`')
    return value


def set_secret(
    cfg: Cluster, name: str, stdin: TextIO | None = None, prompt: Callable[[str], str] = getpass.getpass
) -> SavedSecret:
    need_root('agentctl secret set')
    secrets = known(cfg)
    if name not in secrets:
        m = COMPANION.match(name)
        comp = next((c for c in cfg['companions'] if m and c['name'] == m.group(1)), None)
        apps = comp['apps'] if comp else ['slack']
        hint = (
            f'no companion {m.group(1)!r}'
            if m and not comp
            else f'{m.group(2)} is not a secret of this {"+".join(apps)} companion ({", ".join(companion_keys(apps))})'
            if m
            else 'known: '
            + ', '.join(n for n in secrets if not n.startswith('companion/'))
            + ', companion/<name>/<file>'
        )
        raise Failed(f'unknown secret {name!r}: {hint}')
    about, path = secrets[name]
    value = read_value(about, stdin, prompt)
    owner = AGENT_UID if name.startswith('companion/') else 0
    folder = os.path.dirname(path)
    if not os.path.isdir(folder):
        os.makedirs(folder, mode=0o700)
        os.chown(folder, owner, owner)
    write_atomic(path, value + '\n', 0o600, (owner, owner))
    say(f'saved {about} to {path}')
    return {'name': name, 'path': path}
