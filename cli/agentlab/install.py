"""`agentctl install`: one-time host setup via the host/install/ steps, then the images."""

import glob
import os
import subprocess
from collections.abc import Collection, Mapping
from typing import TypedDict

from . import cloudflare, config, images, preflight
from .config import Cluster
from .util import OUT, REPO, Failed, Needs, Plan, need_root, say, size_bytes, warn


class Installed(TypedDict):
    steps: list[str]


def step_env(cfg: Cluster, config_path: str) -> dict[str, str]:
    total = size_bytes(cfg['limits']['total_memory'])
    return {
        **os.environ,
        'AGENTLAB_REPO': REPO,
        'AGENTLAB_CONFIG': os.path.abspath(config_path),
        'AGENTLAB_DATA': cfg['data'],
        'AGENTLAB_DEPLOY': cfg['deploy'],
        'AGENTLAB_ISOLATION': cfg['isolation'],
        'AGENTLAB_INGRESS': cfg['auth']['ingress'],
        'AGENTLAB_CF_NETWORK': 'private' if config.private_network(cfg) else '',
        'AGENTLAB_HUB_PORT': str(cfg['auth']['hub_port']),
        'AGENTLAB_ANDROID': '1' if cfg['android']['enabled'] else '',
        'AGENTLAB_SYSTEM_IMAGE': cfg['android']['system_image'],
        'AGENTLAB_MEMORY_MAX': str(total),
        'AGENTLAB_MEMORY_HIGH': str(max(total - 2 * 2**30, int(total * 0.9))),
        'AGENTLAB_BACKUP_TIME': cfg['backups']['time'],
        'AGENTLAB_BACKUPS': '1' if cfg['backups']['enabled'] else '',
        'AGENTLAB_UPDATE_TIME': cfg['updates']['time'],
        'AGENTLAB_UPDATES': '1' if cfg['updates']['agentlab'] == 'daily' else '',
        'AGENTLAB_SERVE': '' if config.ports_only(cfg) else '1',
        'AGENTLAB_COOLIFY_TOKEN': cfg['coolify']['token_file'],
        'AGENTLAB_COOLIFY_URL': cfg['coolify']['url'],
        'AGENTLAB_COOLIFY_DOMAIN': cfg['coolify_domain'],
        'AGENTLAB_ADMIN_EMAIL': cfg['auth']['admins'][0],
        'AGENTLAB_TUNNEL_TOKEN': f'{cfg["data"]}/secrets/cloudflare-tunnel.token',
        'AGENTLAB_TUNNEL_PROTOCOL': cfg['cloudflare']['protocol'],
    }


def units(cfg: Cluster, config_path: str, plan: Plan) -> None:
    """Re-render the host's systemd units on an installed host, e.g. the slice's cap after total_memory changes."""
    if plan.dry or not os.path.exists('/etc/systemd/system/agentlab.slice'):
        return
    path = os.path.join(REPO, 'host', 'install', '70-units.sh')
    p = subprocess.run(['bash', path], env=step_env(cfg, config_path), check=False, capture_output=True, text=True)
    for line in (p.stdout + p.stderr).splitlines():
        if line.startswith('changed'):
            say(f'  {line}')
    if p.returncode:
        warn(f'host units not updated (exit {p.returncode}): run agentctl install --only units')


def base_packages(plan: Plan, run: preflight.Runner = subprocess.run) -> None:
    """preflight.BASE packages added after this host's install (btrfs-progs), installed by apply and update with
    host/install/lib.sh's apt_install; a failure is a warning with its fix, the other steps go on."""
    missing = preflight.missing_base(run)
    if missing:
        plan.do(f'install missing host packages: {", ".join(missing)}', fn=lambda: _apt_install(missing, run))


def _apt_install(packages: list[str], run: preflight.Runner) -> None:
    lib = os.path.join(REPO, 'host', 'install', 'lib.sh')
    cmd = ['bash', '-c', 'source "$0" && apt_install "$@"', lib, *packages]
    p = run(cmd, capture_output=True, text=True, check=False)
    if p.returncode:
        why = ((p.stdout or '') + (p.stderr or '')).strip().splitlines()[-1:] or [f'exit {p.returncode}']
        warn(f'host packages not installed ({why[0]}): run sudo apt-get install -y {" ".join(packages)}')


def tunnel_first(cfg: Cluster, env: Mapping[str, str], config_path: str) -> None:
    """Create the tunnel token before the cloudflared step when the API token is saved."""
    if cfg['auth']['ingress'] != 'cloudflared' or os.path.exists(env['AGENTLAB_TUNNEL_TOKEN']):
        return
    if not os.path.exists(cfg['cloudflare']['api_token_file']):
        return
    say('  creating the Cloudflare tunnel first (agentctl cloudflare setup)')
    cloudflare.setup(cfg, Plan(False), config_path)


def steps() -> list[str]:
    return sorted(glob.glob(os.path.join(REPO, 'host', 'install', '[0-9][0-9]-*.sh')))


def install(
    cfg: Cluster, config_path: str, only: Collection[str] | None = None, skip_images: bool = False
) -> Installed:
    need_root('agentctl install')
    blocked = preflight.problems(cfg, refresh=True)
    if blocked:
        raise Needs('; '.join(f'{message} (fix: {fix})' for _, message, fix in blocked))
    env = step_env(cfg, config_path)
    manual: list[str] = []
    for path in steps():
        name = os.path.basename(path)[3:-3]
        if only and name not in only:
            continue
        say(f'== {name}')
        if name == 'cloudflared':
            tunnel_first(cfg, env, config_path)
        p = subprocess.run(['bash', path], env=env, check=False, capture_output=OUT.json, text=True)
        for line in ((p.stdout or '') + (p.stderr or '')).splitlines():
            say(f'  {line}')
        if p.returncode == 2:
            manual.append(name)
        elif p.returncode:
            raise Failed(f'install step {name} failed (exit {p.returncode})')
    if not skip_images and not only:
        say('== images')
        images.ensure(cfg, Plan(False))
    if manual:
        raise Needs(f'steps that need you ({", ".join(manual)}): see above, then run agentctl setup again')
    return {'steps': [os.path.basename(p)[3:-3] for p in steps()]}
