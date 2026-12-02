"""`agentctl doctor`: every check the cluster depends on, each with its fix."""

import fcntl
import json
import os
import platform
import re
import shutil
import socket
import time
import urllib.parse
import urllib.request
from collections.abc import Callable

from . import (
    cloudflare,
    config,
    convert,
    coolify,
    deploy,
    diskimages,
    disks,
    health,
    hostagent,
    preflight,
    render,
    template,
    update,
    wslhost,
)
from .config import Cluster, CompanionCfg
from .health import Check, Checks
from .util import LOCK, is_root, lock_holder, run, size_bytes

LOCK_HOURS = 6
PF_EXITING = 0x4
DUMPING = ('do_coredump', 'coredump_wait', 'wait_task_inactive')


def _private(path: str) -> bool | None:
    """Whether a root-only file exists, or None when this user can't look (a 0700 secrets folder)."""
    if not path:
        return False
    if is_root() or os.access(os.path.dirname(path) or '/', os.X_OK):
        return os.path.isfile(path)
    return None


OLD_SYSBOX_DROPIN = '/etc/systemd/system/sysbox-mgr.service.d/agentlab.conf'  # host/install/20-sysbox.sh removes it


def _kernel() -> tuple[int, int]:
    m = re.match(r'(\d+)\.(\d+)', platform.release())
    return (int(m.group(1)), int(m.group(2))) if m else (0, 0)


def _os_name() -> tuple[str, str, str]:
    try:
        with open('/etc/os-release') as f:
            info = dict(line.rstrip().split('=', 1) for line in f if '=' in line)
        return info.get('PRETTY_NAME', '').strip('"'), info.get('ID', ''), info.get('VERSION_ID', '').strip('"')
    except OSError:
        return 'unknown', '', ''


def _mem_total() -> int:
    try:
        with open('/proc/meminfo') as f:
            return int(next(line for line in f if line.startswith('MemTotal')).split()[1]) * 1024
    except (OSError, StopIteration):
        return 0


def _active(unit: str) -> bool:
    return run(['systemctl', 'is-active', unit], check=False)[1] == 'active'


def _listening(port: int, host: str = '127.0.0.1') -> bool:
    try:
        with socket.create_connection((host, port), timeout=2):
            return True
    except OSError:
        return False


def host(cfg: Cluster, c: Checks) -> None:
    name, distro, version = _os_name()
    c.add(
        'os',
        (distro == 'ubuntu' and version in ('22.04', '24.04')) or (distro == 'debian' and version in ('12', '13')),
        f'OS: {name}',
        'agentlab is built on Ubuntu 24.04 and runs on Ubuntu 22.04 and Debian 12 and 13; others may work',
        'warning',
    )
    # Sysbox needs ID-mapped mounts (Linux 5.12+).
    kernel = _kernel()
    c.add(
        'kernel',
        kernel >= (5, 19) or cfg['isolation'] != 'sysbox',
        f'kernel {platform.release()}',
        'Sysbox works on Linux 5.12+ but runs best on 5.19+: upgrade the kernel'
        if kernel >= (5, 12)
        else 'Sysbox needs Linux 5.12+ (ID-mapped mounts): upgrade the kernel',
        'warning' if kernel >= (5, 12) else 'error',
    )
    if cfg['isolation'] == 'sysbox' and wslhost.is_wsl():
        c.add(
            'wsl-sysbox',
            False,
            'isolation = "sysbox" on WSL',
            'Sysbox cannot run on WSL: set isolation = "unconfined" (one person only) or use a Linux server',
        )
    if wslhost.is_wsl() and cfg['wsl_autostart']:
        _wsl_autostart(c)
    owners = {a['owner'] for a in cfg['agents']}
    c.add(
        'isolation',
        cfg['isolation'] == 'sysbox' or len(owners) <= 1,
        f'isolation = {cfg["isolation"]} with {len(owners)} people',
        'unconfined containers are not a boundary between people: agentctl install (Sysbox), then set '
        'isolation = "sysbox"',
        'warning',
    )
    total = _mem_total()
    want = size_bytes(cfg['limits']['total_memory'])
    reserve = cfg['limits'].get('host_reserve') or '15%'
    c.add(
        'memory',
        total and want <= total - config.reserved(reserve, total),
        f'limits.total_memory {cfg["limits"]["total_memory"]} of {total / 2**30:.0f} GiB RAM',
        f'leave [limits] host_reserve ({reserve}) to the host: lower total_memory, or set it to "auto"',
        'error' if want > total else 'warning',
    )
    storage(cfg, c)


def _wsl_autostart(c: Checks) -> None:
    if not os.access(wslhost.POWERSHELL, os.X_OK):
        return
    t = wslhost.task()
    c.add(
        'wsl-autostart',
        t is not None and t[0] == 'Running',
        f'WSL autostart task: {t[0].lower()}, starts at {t[1]}' if t else 'WSL autostart task: not registered',
        'sudo agentctl apply, from a WSL terminal (as administrator, so it starts at boot)'
        if not t
        else r"Start-ScheduledTask -TaskPath '\agentlab\' -TaskName Autostart (in Windows PowerShell)",
        'warning',
    )


def storage(cfg: Cluster, c: Checks) -> None:
    root = cfg['data'] if os.path.isdir(cfg['data']) else '/'
    fs = disks.usage(root)
    assert fs is not None  # root exists: checked just above, or '/'
    units = disks.units(cfg)
    if not units:
        c.add(
            'storage',
            True,
            f'shared folder {cfg["data"]}/agents on the host disk: '
            f'{fs["used"] / 2**30:.0f} of {fs["size"] / 2**30:.0f} GiB used',
        )
        return
    allocated = sum(os.stat(u['image']).st_blocks * 512 for u in units if os.path.exists(u['image']))
    promised = sum(size_bytes(u['size']) for u in units)
    c.add(
        'storage-budget',
        promised - allocated <= fs['avail'],
        f'storage images may grow by {(promised - allocated) / 2**30:.0f} GiB; '
        f'{fs["avail"] / 2**30:.0f} GiB free on the host disk',
        'lower [storage] pool_size / person_size, or free space on the host',
        'warning',
    )
    images = {i['path']: i for i in diskimages.listing(cfg)}
    stored = disks.stored(cfg)[0]
    for u in units:
        i = images.get(u['image'])  # sparse: `ls` shows what it can hold, not what it takes
        use = disks.usage(u['mount']) if os.path.ismount(u['mount']) else None
        mine = sum(b for a, b in stored.items() if f'agentlab-agent-{a}' in u['stacks'])
        c.add(
            f'storage-{u["name"]}',
            use is not None,
            f'{u["name"]} disk mounted at {u["mount"]}'
            + (f': {use["used"] / 2**30:.1f} of {use["size"] / 2**30:.0f} GiB used' if use else '')
            + (f', its agents store {mine / 2**30:.1f} GiB (last scan)' if use and mine else '')
            + (f' (image {diskimages.gib(i["real"])} on the host disk)' if i else ''),
            'agentctl apply',
        )
    for i in diskimages.orphans(cfg):
        c.add(
            f'storage-unused-{i["person"]}',
            False,
            f'{i["path"]}: not used by any agent ({diskimages.gib(i["real"])} on disk, last changed '
            f'{diskimages.day(i["changed"])})',
            f'archive or remove it ({diskimages.remove_command(i["person"])} [--archive]); '
            'agentlab never deletes a disk itself',
            'warning',
        )
    for disk, (moving, text) in convert.lines(cfg).items():
        fix = 'sudo agentctl update' if 'Waiting for' in text else 'sudo agentctl apply'
        c.add(f'convert-{disk}', moving, f'{disk} disk: {text}', fix, 'warning')


def docker(cfg: Cluster, c: Checks) -> bool:
    has = shutil.which('docker') is not None
    rc, version = run(['docker', 'version', '--format', '{{.Server.Version}}'], check=False) if has else (1, '')
    if rc and has and not is_root() and 'permission denied' in version.lower():
        c.sudo('docker', 'Docker and everything running in it (this user cannot reach the Docker socket)')
        return False
    c.add('docker', rc == 0, f'Docker {version}' if rc == 0 else 'Docker not running', 'agentctl install')
    if rc:
        return False
    c.add(
        'compose',
        run(['docker', 'compose', 'version'], check=False)[0] == 0,
        'docker compose plugin',
        'agentctl install',
    )
    if cfg['isolation'] == 'sysbox':
        sysbox(c)
    return True


def sysbox(c: Checks) -> None:
    runtimes = run(['docker', 'info', '--format', '{{json .Runtimes}}'], check=False)[1]
    c.add(
        'sysbox',
        'sysbox-runc' in runtimes and _active('sysbox'),
        'Sysbox runtime',
        'agentctl install (installs Sysbox CE and registers sysbox-runc)',
    )
    c.add(
        'sysbox-dropin',
        not os.path.exists(OLD_SYSBOX_DROPIN),
        'no leftover sysbox-mgr options',
        'agentctl install --only sysbox (removes an earlier agentlab drop-in that stops sysbox-mgr from starting)',
    )


def android(cfg: Cluster, c: Checks) -> None:
    if not cfg['android']['enabled']:
        return
    kvm = os.path.exists('/dev/kvm') and (not is_root() or os.access('/dev/kvm', os.R_OK | os.W_OK))
    c.add(
        'kvm',
        kvm,
        '/dev/kvm usable',
        'enable virtualization (VT-x/AMD-V) in the BIOS, then agentctl install; or set [android] enabled = false',
    )
    sdk = f'{cfg["data"]}/shared/android-sdk'
    c.add('android-sdk', os.path.exists(f'{sdk}/emulator/emulator'), f'Android SDK in {sdk}', 'agentctl install')


def _domain_levels(cfg: Cluster, c: Checks) -> None:
    zone = cfg['cloudflare']['zone']
    if not zone:
        return
    for host_name in render.public_hosts(cfg):
        one_below = host_name.endswith('.' + zone) and '.' not in host_name[: -len(zone) - 1]
        c.add(
            f'level-{host_name}',
            one_below,
            f'{host_name} is one label below {zone}',
            f"Cloudflare's free certificate covers only <name>.{zone}: use a name like agents.{zone}",
            'warning',
        )


def access(cfg: Cluster, c: Checks) -> None:
    mode, ingress = cfg['auth']['mode'], cfg['auth']['ingress']
    if mode == 'none' and not config.ports_only(cfg):
        c.add(
            'auth',
            False,
            'auth.mode = "none": only this machine can reach the agents, and everyone is admin',
            'for real use set [auth] mode to cloudflare-access, tailscale or tinyauth',
            'warning',
        )
    if ingress == 'cloudflared':
        _cloudflared(cfg, c)
    token_file = cfg['cloudflare'].get('api_token_file')
    if (ingress == 'cloudflared' or mode == 'cloudflare-access') and token_file and not os.access(token_file, os.R_OK):
        if not is_root() and _private(token_file) is not False:
            c.sudo('cloudflare-token', f'the Cloudflare API token in {token_file} and what it can reach')
    elif (ingress == 'cloudflared' or mode == 'cloudflare-access') and cloudflare.configured(cfg):
        _cloudflare_token(cfg, c)
    if mode == 'cloudflare-access':
        _cloudflare_access(cfg, c)
        if config.private_network(cfg) or cfg['auth']['cloudflare']['require_warp']:
            _client_only(cfg, c)
        if config.private_network(cfg) and cfg['bark']['port']:
            _bark(cfg, c)
    if mode == 'tailscale':
        _tailscale(cfg, c)
    if mode == 'tinyauth':
        _tinyauth(cfg, c)
    if ingress == 'public':
        for port in (80, 443):
            c.add(
                f'public-{port}',
                _listening(port),
                f'edge listening on :{port}',
                f"agentctl apply; then open port {port} in the server's and the network's firewall",
            )
    published = [p for a in cfg['agents'] for p in a['publish'].values()] + [cfg['hub']['publish'] or None]
    if any(published):
        c.add(
            'published',
            False,
            f'ports published on {cfg["publish_address"]}: '
            f'{", ".join(str(p) for p in published if p)} (they skip the edge and the gate)',
            'fine for a one-person setup behind your own firewall; remove [agents.publish] / [hub] publish otherwise',
            'warning',
        )


def _cloudflared(cfg: Cluster, c: Checks) -> None:
    token = f'{cfg["data"]}/secrets/cloudflare-tunnel.token'
    if _private(token) is None:
        c.sudo('tunnel-token', f'tunnel token in {token}')
    else:
        c.add('tunnel-token', _private(token), f'tunnel token in {token}', 'agentctl cloudflare setup')
    if not config.private_network(cfg):
        c.add(
            'cloudflared',
            bool(shutil.which('cloudflared')) and _active('cloudflared'),
            'cloudflared running',
            'agentctl install (after agentctl cloudflare setup wrote the token)',
        )
    _tunnel_protocol(cfg, c, _tunnel_log(cfg))
    _domain_levels(cfg, c)


def _tunnel_log(cfg: Cluster) -> str:
    """The last 10 minutes of cloudflared's log: the core stack's container, or the host unit for public names."""
    if not config.private_network(cfg):
        return run(['journalctl', '-u', 'cloudflared', '--since', '-10min', '-o', 'cat'], check=False)[1]
    ids = deploy.containers(cfg, 'agentlab-core', 'cloudflared')
    return run(['docker', 'logs', '--since', '10m', ids[0]], check=False)[1] if ids else ''


def _tunnel_protocol(cfg: Cluster, c: Checks, log: str) -> None:
    """A tunnel that keeps failing to dial QUIC and never registers since: outbound UDP 7844 is blocked."""
    lines = log.splitlines()
    failed = [i for i, line in enumerate(lines) if 'dial a quic connection' in line or 'edge with quic' in line]
    registered = [i for i, line in enumerate(lines) if 'Registered tunnel connection' in line]
    if not failed:
        return
    protocol = cfg['cloudflare']['protocol']
    recovered = bool(registered) and registered[-1] > failed[-1]
    c.add(
        'tunnel-quic',
        recovered,
        f'cloudflared ({protocol}) failed to dial QUIC, then registered'
        if recovered
        else f'cloudflared ({protocol}) keeps failing to dial QUIC and has not registered since: the tunnel is down',
        'this network blocks outbound UDP 7844: set [cloudflare] protocol = "http2" in cluster.toml, then agentctl apply'
        if protocol != 'http2'
        else 'agentctl apply (the running tunnel predates protocol = "http2")',
    )


def _bark(cfg: Cluster, c: Checks) -> None:
    """Phones on the client reach only routed private names: bark_public must be one (the default is Bark's own)."""
    public = cfg['bark']['public']
    routed = urllib.parse.urlsplit(public).hostname in render.private_names(cfg)
    c.add(
        'bark-private',
        routed,
        f'phones link Bark at {public}, a private name over the tunnel'
        if routed
        else f'[hub] bark_public {public} is not a private name routed over the tunnel: phones cannot link Bark',
        f'remove [hub] bark_public (the default is https://{cfg["bark"]["hostname"]}, or http:// without https), '
        'then agentctl apply',
        'warning',
    )


def _cloudflare_token(cfg: Cluster, c: Checks) -> None:
    try:
        probes = cloudflare.probe_token(cfg)
    except Exception as e:
        c.add('cloudflare-token', False, f'Cloudflare API: {e}', 'agentctl secret set cloudflare-api (a new token)')
        return
    if probes is None:
        c.add(
            'cloudflare-token',
            False,
            'Cloudflare API token is valid',
            'the token was refused (expired, revoked or mistyped): create a new one in My Profile → API Tokens, '
            'then agentctl secret set cloudflare-api',
        )
        return
    c.add('cloudflare-token', True, 'Cloudflare API token is valid')
    for name, ok in probes:
        c.add(
            f'cloudflare-token-{name}',
            ok,
            f'token reaches {name}' if ok else f'token lacks {cloudflare.PERMISSIONS[name]}',
            f'edit the token (My Profile → API Tokens) and add: {cloudflare.PERMISSIONS[name]}',
        )


def _cloudflare_access(cfg: Cluster, c: Checks) -> None:
    c.add(
        'audience',
        bool(cfg['auth']['cloudflare']['team'] and cfg['auth']['cloudflare']['audience']),
        'Cloudflare Access application known (team and audience)',
        'agentctl cloudflare setup (finds the team and creates the application); until then the gate refuses everyone',
    )
    token_file = cfg['cloudflare'].get('api_token_file')
    if not is_root() and token_file and not os.access(token_file, os.R_OK) and _private(token_file) is not False:
        c.sudo('cloudflare-api', 'the Access login methods (the API token is root-only)')
        return
    if not cloudflare.configured(cfg):
        c.add(
            'cloudflare-api',
            False,
            'Cloudflare API token saved',
            'create a token (My Profile → API Tokens) and save it: agentctl secret set cloudflare-api',
            'warning',
        )
        return
    try:
        idps = cloudflare.identity_providers(cfg)
    except Exception as e:
        c.add('cloudflare-api', False, f'Cloudflare API: {e}', 'agentctl secret set cloudflare-api (a new token)')
        return
    wanted = cfg['cloudflare'].get('login_method')
    if wanted:
        names = [str(i.get('name', '')) for i in idps]
        c.add(
            'login-method',
            wanted.strip().lower() in {n.strip().lower() for n in names},
            f'login method {wanted!r} exists in Cloudflare Zero Trust',
            f'set [auth.cloudflare] login_method to one of: {", ".join(names) or "(none yet: add one in Zero Trust)"}',
        )
        return
    offered = ', '.join(str(i.get('name', '')) for i in idps)
    c.add(
        'login-methods',
        True,
        f'Zero Trust login methods offered: {offered or "none listed (the one-time PIN by email still works)"}'
        + ('; [auth.cloudflare] login_method can pin people to one' if offered else ''),
    )


def _client_only(cfg: Cluster, c: Checks) -> None:
    if not cloudflare.configured(cfg) or (
        not is_root() and not os.access(cfg['cloudflare']['api_token_file'], os.R_OK)
    ):
        return
    try:
        checks = cloudflare.client_only_checks(cfg)
    except Exception as e:
        c.add('client-only', False, f'Cloudflare API: {e}', 'agentctl secret set cloudflare-api (a new token)')
        return
    for cid, ok, message, fix, severity in checks:
        c.add(cid, ok, message, fix, 'warning' if severity == 'info' else severity)


WINDOWS_TAILSCALE = '/mnt/c/Program Files/Tailscale/tailscale.exe'


def tailscale_cli() -> str | None:
    """The tailscale command: Linux's own, or on WSL the Windows one."""
    if shutil.which('tailscale'):
        return 'tailscale'
    if wslhost.is_wsl() and os.access(WINDOWS_TAILSCALE, os.X_OK):
        return WINDOWS_TAILSCALE
    return None


def _tailscale(cfg: Cluster, c: Checks) -> None:
    cli = tailscale_cli()
    rc, out = run([cli, 'status', '--json'], check=False) if cli else (1, '')
    try:
        status = json.loads(out) if rc == 0 else {}
    except ValueError:
        status = {}
    state = status.get('BackendState', '')
    c.add(
        'tailscale',
        state == 'Running',
        f'Tailscale {state or "not running"}' + (' (Windows)' if cli == WINDOWS_TAILSCALE else ''),
        'install Tailscale and run: sudo tailscale up (on WSL: Tailscale for Windows, signed in)',
    )
    if config.ports_only(cfg):
        c.add(
            'tailscale-ports',
            True,
            'everything is on published ports over your tailnet: tailscale serve and tailnet HTTPS are not used',
        )
        c.add(
            'tailscale-acl',
            False,
            "who may reach the published ports is decided by your tailnet ACL and this host's firewall",
            'manual: allow only your own devices to reach this node on the published ports',
            'warning',
        )
        return
    if state == 'Running':
        c.add(
            'tailscale-https',
            bool(status.get('CertDomains')),
            'tailnet HTTPS certificates (tailscale serve needs them)',
            'manual: Tailscale admin console → DNS → enable MagicDNS and HTTPS Certificates',
        )
    serve = run([cli, 'serve', 'status', '--json'], check=False)[1] if cli else ''
    want = [f'127.0.0.1:{render.INGRESS_PORT}', f'127.0.0.1:{render.HUB_INGRESS_PORT}']
    c.add(
        'tailscale-serve',
        all(w in serve for w in want),
        'tailscale serve maps 443 and the hub port to the edge',
        'agentctl install (step tailscale)',
    )
    c.add(
        'tailscale-acl',
        False,
        'who may reach this machine is decided by your tailnet ACL',
        'manual: in the Tailscale admin console, allow exactly the agent owners and admins to reach this node on '
        f'443 and {cfg["auth"]["hub_port"]}',
        'warning',
    )


def _tinyauth(cfg: Cluster, c: Checks) -> None:
    t = cfg['tinyauth']
    for key in ('google_client_id_file', 'google_client_secret_file'):
        if _private(t[key]) is None:
            c.sudo(f'tinyauth-{key}', f'tinyauth {key.replace("_", " ")}: {t[key]}')
            continue
        c.add(
            f'tinyauth-{key}',
            os.path.isfile(t[key]),
            f'tinyauth {key.replace("_", " ")}: {t[key]}',
            'create a Google OAuth client (redirect https://'
            f'{t["domain"]}/api/oauth/callback/google), then agentctl secret set tinyauth-google-id and '
            'agentctl secret set tinyauth-google-secret',
        )
    m = re.search(r':v?(\d+)\.(\d+)\.(\d+)$', t['image'])
    fixed = m and tuple(int(x) for x in m.groups()) >= (5, 1, 3)
    c.add(
        'tinyauth-version',
        fixed,
        f'tinyauth image {t["image"]}',
        f'use {config.TINYAUTH_IMAGE} or newer (fixes CVE-2026-77560 and GHSA-r27r-rr9v-vv37)',
        'warning',
    )
    try:
        req = urllib.request.Request(f'http://127.0.0.1:{render.INGRESS_PORT}/', headers={'Host': t['domain']})
        with urllib.request.urlopen(req, timeout=5):
            ok = True
    except Exception:
        ok = False
    c.add('tinyauth', ok, f'tinyauth answers on {t["domain"]}', 'agentctl apply; then agentctl status')


def coolify_check(cfg: Cluster, c: Checks) -> None:
    if cfg['deploy'] != 'coolify':
        return
    if _private(cfg['coolify']['token_file']) is None:
        c.sudo('coolify', 'the Coolify API (its token is root-only)')
        return
    try:
        coolify.Api(cfg).call('GET', '/version')
        c.add('coolify', True, 'Coolify API reachable')
    except Exception as e:
        c.add(
            'coolify',
            False,
            f'Coolify: {e}',
            f'create an API token in Coolify ({cfg["coolify"]["url"]} → Keys & Tokens → API tokens, permission root), '
            'then agentctl secret set coolify',
        )


def cluster(cfg: Cluster, c: Checks) -> None:
    for a in cfg['agents']:
        c.add(
            f'agent-dir-{a["id"]}',
            os.path.isdir(f'{a["path"]}/home'),
            f'{a["id"]} files at {a["path"]}',
            'agentctl apply',
        )
    units = ['agentlab-disks.service', 'agentlab-throttle.service', 'agentlab-watch.service', 'agentlab-janitor.timer']
    units += ['agentlab-backup.timer'] if cfg['backups']['enabled'] else []
    units += ['agentlab-update.timer'] if cfg['updates']['agentlab'] == 'daily' else []
    for unit in [*units, 'agentlab-firewall.service']:
        c.add(f'unit-{unit}', _active(unit), f'{unit} active', 'agentctl install')
    if not cfg['backups']['enabled']:
        c.add('backups', True, 'nightly backups are off ([backups] enabled = false); `agentctl backup run` still works')
    updates(cfg, c)
    c.add('slice', os.path.isdir('/sys/fs/cgroup/agentlab.slice'), 'agentlab.slice memory cap', 'agentctl install')
    lock(c)
    stuck(c)
    if not is_root():
        c.sudo('firewall', 'the agentlab firewall table (nft needs root)')
        rules = None
    else:
        rules = run(['nft', 'list', 'set', 'inet', 'agentlab', 'agents'], check=False)[1]
    missing = [a['id'] for a in cfg['agents'] if rules is not None and config.agent_ip(a) not in rules]
    if rules is not None:
        c.add(
            'firewall',
            not missing,
            'firewall covers every agent' if not missing else f'firewall misses {", ".join(missing)}',
            'agentctl install && agentctl apply',
        )
    for name, _, _ in deploy.networks(cfg):
        c.add(
            f'network-{name}',
            run(['docker', 'network', 'inspect', name], check=False)[0] == 0,
            f'network {name}',
            'agentctl apply',
        )
    stacks(cfg, c)


def stacks(cfg: Cluster, c: Checks) -> None:
    """Every stack up, each of its containers running; a companion stopped until its owner sets it up is a warning."""
    companions = {f'agentlab-companion-{comp["name"]}': comp for comp in cfg['companions']}
    for stack in render.stacks(cfg):
        up = set(deploy.containers(cfg, stack))
        down = [cid for cid in deploy.containers(cfg, stack, all_states=True) if cid not in up]
        names = [run(['docker', 'inspect', '-f', '{{.Name}}', cid], check=False)[1].strip().lstrip('/') for cid in down]
        unset = not up and stack in companions and unconfigured(cfg, companions[stack])
        if unset:  # stopped by design until its owner adds its chat-app secrets: theirs to do, not the admin's
            comp = companions[stack]
            owner = render.agent_of(cfg, comp)['owner']
            c.add(
                f'stack-{stack}',
                False,
                f'{comp["name"]} companion ({owner}) is not configured: missing {unset}',
                f'{owner} adds them on the hub (Companions → {comp["display_name"]}), then restarts it',
                'warning',
            )
        elif not up:
            c.add(f'stack-{stack}', False, f'{stack} not running', 'agentctl apply')
        else:  # one stopped container (the hub after a disk shrink) takes a site down while the rest runs
            msg = f'{stack} running' if not down else f'{stack}: {", ".join(names)} stopped'
            c.add(f'stack-{stack}', not down, msg, f'docker start {" ".join(names)}' if down else 'agentctl apply')


def unconfigured(cfg: Cluster, comp: CompanionCfg) -> str:
    """What a companion that stopped as "not configured" misses ("owner.txt, bot-token.txt"), from its status.json
    (companion/base/run.py); '' when it is not in that state."""
    s = template.status(cfg, comp) or {}
    if s.get('state') != 'not configured':
        return ''
    return str(s.get('error') or '').partition('missing ')[2].split(' (')[0] or 'its secrets'


def prerequisites(cfg: Cluster, c: Checks) -> None:
    blocked = preflight.problems(cfg)
    for cid, message, fix in blocked:
        c.add(cid, False, message, fix, 'warning' if cid == 'host-packages' and 'empty' in message else 'error')
    if not blocked:
        c.add('host-supported', True, 'this host has what the install steps need')
    missing = preflight.missing_base()
    c.add(
        'host-base',
        not missing,
        f'host packages not installed: {", ".join(missing)}' if missing else 'host packages installed',
        f'sudo agentctl update (or apply) installs them; by hand: sudo apt-get install -y {" ".join(missing)}',
    )


def run_all(cfg: Cluster) -> list[Check]:
    c = Checks()
    host(cfg, c)
    prerequisites(cfg, c)
    if docker(cfg, c):
        cluster(cfg, c)
        health.core_checks(cfg, c)
        health.checks(cfg, c)
    android(cfg, c)
    access(cfg, c)
    hostagent.checks(cfg, c)
    coolify_check(cfg, c)
    return c.items


def updates(cfg: Cluster, c: Checks) -> None:
    if cfg['updates']['agentlab'] != 'daily':
        c.add(
            'updates', True, 'nightly self-update is off ([updates] agentlab = "off"); `agentctl update` works by hand'
        )
    last = update.last(cfg)
    if not last:
        return
    if last.get('result') == 'failed':
        c.add(
            'update-last',
            False,
            f'the last update ({last.get("at", "?")}) failed: {last.get("error", "")}',
            'fix the cause, then `agentctl update`',
            'warning' if last.get('scheduled') else 'info',
        )
    elif last.get('agents_deferred'):
        c.add(
            'update-last',
            False,
            f'the last update ({last.get("at", "?")}) left {", ".join(last["agents_deferred"])} for later: busy all window',
            'it goes on the next update, or `agentctl apply --force` now (interrupts the running turn)',
            'info',
        )
    else:
        c.add('update-last', True, f'last update {last.get("at", "?")}: {last.get("commit", "")} ok')


def lock(c: Checks, path: str = LOCK, hours: float = LOCK_HOURS) -> None:
    """A change holding agentctl's lock for hours is likely stuck, and every other change waits behind it."""
    try:
        f = open(path)  # noqa: SIM115
    except OSError:
        return
    with f:
        try:
            fcntl.flock(f, fcntl.LOCK_SH | fcntl.LOCK_NB)
            return  # free
        except BlockingIOError:
            pass
    holder = lock_holder(path)
    age_h = (time.time() - os.path.getmtime(path)) / 3600
    c.add(
        'agentctl-lock',
        age_h < hours,
        f'agentctl change running: {holder or "unknown holder"}',
        'if that process is stuck, stop it; other changes (the nightly update too) wait behind it',
    )


def _stuck_tasks(proc: str) -> dict[str, tuple[str, str]]:
    """{pid: (name, why)} for threads in uninterruptible sleep while dying or dumping core: they never wake."""
    out: dict[str, tuple[str, str]] = {}
    for pid in filter(str.isdigit, os.listdir(proc)):
        try:
            tids = os.listdir(f'{proc}/{pid}/task')
        except OSError:
            continue
        for tid in tids:
            try:
                with open(f'{proc}/{pid}/task/{tid}/stat') as f:
                    stat = f.read()
                with open(f'{proc}/{pid}/task/{tid}/wchan') as f:
                    wchan = f.read().strip()
            except OSError:
                continue
            name, rest = stat[stat.find('(') + 1 : stat.rfind(')')], stat[stat.rfind(')') + 2 :].split()
            if rest[0] != 'D':
                continue
            if wchan in DUMPING:
                out[pid] = (name, 'dumping core')
            elif int(rest[6]) & PF_EXITING:
                out.setdefault(pid, (name, 'exiting'))
    return out


def _container_of(proc: str, pid: str) -> str:
    try:
        with open(f'{proc}/{pid}/cgroup') as f:
            m = re.search(r'(?:docker-|/docker/)([0-9a-f]{64})', f.read())
    except OSError:
        return ''
    return m.group(1) if m else ''


def stuck(c: Checks, proc: str = '/proc', sleep: Callable[[float], object] = time.sleep) -> None:
    """A task hung in the kernel can't be killed, and a normal reboot tends to hang waiting on it (#31)."""
    found = _stuck_tasks(proc)
    if found:
        sleep(3)  # a dying process may be flushing its files: count only what's still there
        found = {p: v for p, v in _stuck_tasks(proc).items() if p in found}
    if not found:
        return
    listed = run(['docker', 'ps', '-a', '--no-trunc', '--format', '{{.ID}} {{.Names}}'], check=False)[1]
    names = dict(line.split(' ', 1) for line in listed.splitlines() if ' ' in line)
    tasks = []
    for pid, (name, why) in sorted(found.items(), key=lambda kv: int(kv[0])):
        cid = _container_of(proc, pid)
        where = f', {names.get(cid, f"removed container {cid[:12]}")}' if cid else ''
        tasks.append(f'pid {pid} {name} ({why}{where})')
    c.add(
        'stuck-tasks',
        False,
        f'stuck in the kernel, unkillable: {"; ".join(tasks)}',
        'it goes only with a reboot, and a normal reboot will likely hang on it: plan a forced reset (power-cycle)',
        'warning',
    )
