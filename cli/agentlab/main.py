"""agentctl CLI: exit 0 done, 1 failed, 2 needs --yes, sudo or a manual step."""

import argparse
import fcntl
import json
import os
import sys
import time
from collections.abc import Callable, Mapping, Sequence
from typing import IO, Any

from . import (
    agents,
    apply,
    backup,
    cloudflare,
    companions,
    config,
    convert,
    diskimages,
    doctor,
    hostagent,
    images,
    init,
    install,
    privileges,
    secret,
    setup,
    sizing,
    status,
    update,
)
from .config import Cluster
from .health import Check
from .util import LOCK, NEEDS, OK, OUT, Failed, Plan, lock_holder, say, warn

Result = Mapping[str, Any]  # a command's --json result


def parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog='agentctl', description=(__doc__ or '').split('\n')[0])
    p.add_argument('--config', default=config.DEFAULT_PATH, help=f'cluster.toml (default {config.DEFAULT_PATH})')
    p.add_argument('--json', action='store_true', help='machine-readable output on stdout')
    sub = p.add_subparsers(dest='cmd', required=True)
    st = sub.add_parser('setup', help='guided setup: asks a few questions, then installs and starts everything')
    st.add_argument('--reach', choices=list(setup.REACH), help='how people reach the agents')
    st.add_argument('--no-pull', action='store_true', help="don't fetch the latest agentlab first")
    st.add_argument('--pulled', action='store_true', help=argparse.SUPPRESS)  # the re-run after a pull
    st.add_argument('--admin', help='your email (the admin)')
    st.add_argument('--domain', help='the address of the agents (a machine name on your own network)')
    st.add_argument('--hub-domain', help='the address of the dashboard (cloudflare, tinyauth)')
    st.add_argument('--tinyauth-domain', help='the address of the sign-in page (tinyauth)')
    st.add_argument('--people', help='who gets agents: "sara@example.com=2, omar@example.com"')
    st.add_argument('--agents', help='just me: your agents\' names, e.g. "work, personal"')
    st.add_argument('--allow-domains', help='also let everyone at these email domains sign in')
    st.add_argument('--storage', choices=['shared', 'per-person'])
    st.add_argument('--android', action=argparse.BooleanOptionalAction, default=None)
    st.add_argument('--deploy', choices=['compose', 'coolify'])
    st.add_argument(
        '--network',
        choices=['private', 'public'],
        help='cloudflare: private = only devices on the Cloudflare One (WARP) client; public = a sign-in page',
    )
    st.add_argument(
        '--https',
        action=argparse.BooleanOptionalAction,
        default=None,
        help="cloudflare private: HTTPS with a Let's Encrypt certificate (default); --no-https keeps plain HTTP",
    )
    st.add_argument('--isolation', choices=['sysbox', 'unconfined'])
    st.add_argument('--name', help='a short name for this cluster (default: the machine name)')
    st.add_argument('--yes', action='store_true', help='replace an existing cluster.toml with the new answers')
    st.add_argument('--config-only', action='store_true', help='write cluster.toml and stop')
    se = sub.add_parser('secret', help='save a secret where agentlab reads it').add_subparsers(
        dest='action', required=True
    )
    ss = se.add_parser('set', help='save a secret from stdin (hidden prompt at a terminal)')
    ss.add_argument('name', help='e.g. cloudflare-api, coolify, tailscale-authkey, companion/<name>/bot-token.txt')
    se.add_parser('list', help='the secrets this cluster uses and whether each is saved')
    sub.add_parser('init', help='first command on a new server: agentctl on PATH, the agentlab group, a starter config')
    sub.add_parser('doctor', help='check the host and the config; every problem comes with its fix')
    i = sub.add_parser('install', help='one-time host setup (Docker, Sysbox, cloudflared, Coolify, KVM, units)')
    i.add_argument('--only', nargs='+', metavar='STEP', help='run only these steps (e.g. units firewall)')
    i.add_argument('--skip-images', action='store_true', help='do not build or pull images')
    a = sub.add_parser('apply', help='render and deploy everything to match cluster.toml (idempotent)')
    a.add_argument('--dry-run', action='store_true', help='print the changes, make none')
    a.add_argument('--stack', help='redeploy this stack even if its file did not change')
    a.add_argument('--build', action='store_true', help='rebuild (or re-pull) the images first')
    a.add_argument('--force', action='store_true', help='redeploy every stack, even agents in the middle of a T3 turn')
    ag = sub.add_parser('agent', help='add, remove or list agents').add_subparsers(dest='action', required=True)
    add = ag.add_parser('add', help='add an agent for one person')
    add.add_argument('id')
    add.add_argument('email')
    add.add_argument('--memory', help='memory cap, e.g. 12g (default: [defaults] memory)')
    add.add_argument('--cpus', help='CPU cap, e.g. 4 (default: [defaults] cpus)')
    add.add_argument('--dry-run', action='store_true')
    sa = ag.add_parser('set', help="change an agent's memory or CPUs ('default' drops the override)")
    sa.add_argument('id')
    sa.add_argument('--memory')
    sa.add_argument('--cpus')
    sa.add_argument('--dry-run', action='store_true')
    rm = ag.add_parser('remove', help='remove an agent (prints the plan; deleting data needs --yes)')
    rm.add_argument('id')
    rm.add_argument('--keep-data', action='store_true', help="keep the agent's disk image")
    rm.add_argument('--yes', action='store_true', help="confirm deleting the agent's data")
    rm.add_argument('--dry-run', action='store_true')
    ag.add_parser('list', help='every agent with its owner and limits')
    sg = sub.add_parser('storage', help='disk sizes (per-person storage)').add_subparsers(dest='action', required=True)
    ss = sg.add_parser('set', help='set person_size (a size or "auto") and host_reserve, then apply')
    ss.add_argument('--person-size')
    ss.add_argument('--host-reserve')
    ss.add_argument('--dry-run', action='store_true')
    sc = sg.add_parser(
        'convert', help='move an ext4 disk to btrfs (the background job apply starts; no need to run it)'
    )
    sc.add_argument('disk')
    sc.add_argument('--start', action='store_true', help='start it as the background job, as apply does (a retry)')
    dk = sub.add_parser('disk', help='the disk images, and those no agent uses').add_subparsers(
        dest='action', required=True
    )
    dk.add_parser('list', help='every disk image: its real size, last change and who uses it')
    dp = dk.add_parser('peek', help="an unused disk's top folders, through a read-only mount")
    dp.add_argument('person')
    dr = dk.add_parser('remove', help='delete (or --archive) a disk image no agent uses')
    dr.add_argument('person')
    dr.add_argument('--yes', action='store_true', help='confirm')
    dr.add_argument('--dry-run', action='store_true')
    dr.add_argument('--archive', nargs='?', const='', metavar='DIR', help='move it into DIR (default <data>/archive)')
    ad = ag.add_parser('adopt', help='mark an agent that already has AI sign-ins as onboarded')
    ad.add_argument('id')
    cf = sub.add_parser('cloudflare', help='Cloudflare tunnel, DNS and Access').add_subparsers(
        dest='action', required=True
    )
    cs = cf.add_parser('setup', help='create or update the tunnel, DNS records and the Access application')
    cs.add_argument('--dry-run', action='store_true')
    b = sub.add_parser('backup', help='backups of T3 chats, companion databases and the config')
    bs = b.add_subparsers(dest='action', required=True)
    bs.add_parser('run', help='back up now (the timer does this nightly)')
    bs.add_parser('list', help='backups on this server')
    br = bs.add_parser('restore', help="restore one agent's T3 databases from a backup")
    br.add_argument('date')
    br.add_argument('agent')
    br.add_argument('--yes', action='store_true', help="confirm overwriting the agent's current chats")
    im = sub.add_parser('images', help='build or pull the agentlab images').add_subparsers(dest='action', required=True)
    ib = im.add_parser('build', help='build images from this repo')
    ib.add_argument('names', nargs='*', metavar='NAME', help='any of: agent gate hub companion (default: all needed)')
    ip = im.add_parser('pull', help='pull images from [images] registry')
    ip.add_argument('names', nargs='*', metavar='NAME')
    co = sub.add_parser('companion', help='companions an agent creates for itself (the watcher runs these)')
    cos = co.add_subparsers(dest='action', required=True)
    cc = cos.add_parser('create', help='create a companion for an agent')
    cc.add_argument('agent')
    cc.add_argument('name')
    cc.add_argument('--display-name', default='')
    cc.add_argument(
        '--app',
        action='append',
        choices=config.COMPANION_APPS,
        help='a chat app it lives in, repeatable (the first is its home app; default: slack)',
    )
    for action, about in (
        ('connect', 'add a chat app to a companion'),
        ('disconnect', 'take a chat app off a companion'),
    ):
        cn = cos.add_parser(action, help=about)
        cn.add_argument('agent')
        cn.add_argument('name')
        cn.add_argument('app', choices=config.COMPANION_APPS)
    cr = cos.add_parser('remove', help='remove an agent-created companion (its data is archived)')
    cr.add_argument('agent', help="the companion's agent ('-': whichever agent it belongs to)")
    cr.add_argument('name')
    up = sub.add_parser('update', help='pull agentlab, rebuild the images, apply; busy agents are waited for')
    up.add_argument('--scheduled', action='store_true', help='run by agentlab-update.timer (recorded as such)')
    up.add_argument('--pulled', action='store_true', help=argparse.SUPPRESS)  # the re-run after a pull
    up.add_argument(
        '--resume', action='store_true', help="don't wait for busy agents: restart them now and resume their chats"
    )
    ha = sub.add_parser('host-agent', help='the host agent ([host_agent]): T3 as root on the host, for admins')
    hp = ha.add_subparsers(dest='action', required=True).add_parser('pair', help='a one-time T3 pairing link')
    hp.add_argument('--label', default='host agent', help="the device's name in T3's list")
    sub.add_parser('status', help='agents, health, memory and disk at a glance')
    cf_ = sub.add_parser('config', help='print the resolved config, or `config edit` to change it')
    cf_.add_argument('action', nargs='?', choices=['show', 'edit'], default='show')
    return p


CHANGES = {'apply', 'agent', 'storage', 'disk', 'companion', 'update', 'install', 'backup', 'cloudflare'}
LOCK_WAIT_S = 8 * 3600  # longer than any healthy change (an update waits up to [updates] wait_hours for idle agents)


def one_at_a_time(
    args: argparse.Namespace, wait_s: float = LOCK_WAIT_S, sleep: Callable[[float], object] | None = None
) -> IO[str] | None:
    """Changes wait for each other (the hub, the nightly update and a person can all start one); reads never wait.
    A change that waits past wait_s fails, naming the holder, instead of queueing behind a stuck one forever."""
    if (
        args.cmd not in CHANGES
        or getattr(args, 'dry_run', False)
        or getattr(args, 'action', '') in ('list', 'adopt', 'convert')
    ):
        return None
    try:
        f = open(LOCK, 'a+')  # noqa: SIM115 - held until the process exits (an exec closes it, the new code retakes it)
    except OSError:
        return None  # not root: the command itself will ask for sudo
    sleep, deadline, said = sleep or time.sleep, time.monotonic() + wait_s, False
    while True:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except BlockingIOError:
            holder = lock_holder(LOCK)
            if time.monotonic() >= deadline:
                f.close()
                raise Failed(
                    f'gave up after {wait_s / 3600:g} h waiting for another agentctl change'
                    + (f': {holder}' if holder else '')
                    + '. If it is stuck, stop that process and run this again.'
                ) from None
            if not said:
                say('waiting for another agentctl change to finish' + (f' ({holder})' if holder else '') + '…')
                said = True
            sleep(5)
    f.seek(0)
    f.truncate()
    f.write(f'{os.getpid()} {" ".join(sys.argv[1:])}\n')
    f.flush()
    return f


def dispatch(args: argparse.Namespace) -> Result | None:
    if args.cmd == 'agent' and args.action == 'add':
        return agents.add(args.config, args.id, args.email, args.dry_run, args.memory, args.cpus)
    if args.cmd == 'agent' and args.action == 'set':
        return agents.set_limits(args.config, args.id, args.memory, args.cpus, args.dry_run)
    if args.cmd == 'storage' and args.action == 'convert' and args.start:
        launched = convert.retry(config.load(args.config), args.disk, args.config)
        if not launched['started']:
            raise Failed(f'the {args.disk} disk conversion did not start: {launched["why"]}')
        return dict(launched)
    if args.cmd == 'storage' and args.action == 'convert':
        convert.job(config.load(args.config), args.disk)
        return None
    if args.cmd == 'storage':
        return sizing.set_sizes(args.config, args.person_size, args.host_reserve, args.dry_run)
    if args.cmd == 'agent' and args.action == 'remove':
        return agents.remove(args.config, args.id, args.keep_data, args.yes, args.dry_run)
    if args.cmd == 'companion' and args.action == 'create':
        return companions.create(args.config, args.agent, args.name, args.display_name, args.app or ['slack'])
    if args.cmd == 'companion' and args.action in ('connect', 'disconnect'):
        change = companions.connect if args.action == 'connect' else companions.disconnect
        return change(args.config, args.agent, args.name, args.app)
    if args.cmd == 'companion' and args.agent == '-':  # the hub's remove: the companion's own agent
        return companions.remove(args.config, companions.owner_of(config.load(args.config), args.name), args.name)
    if args.cmd == 'companion':
        return companions.remove(args.config, args.agent, args.name)
    if args.cmd == 'init':
        return init.init(args.config)
    if args.cmd == 'setup':
        if not (args.pulled or args.no_pull):
            fresh_code_then_rerun()
        flags = setup.Flags(
            reach=args.reach,
            admin=args.admin,
            domain=args.domain,
            hub_domain=args.hub_domain,
            tinyauth_domain=args.tinyauth_domain,
            people=args.people,
            agents=args.agents,
            allow_domains=args.allow_domains,
            storage=args.storage,
            android=args.android,
            deploy=args.deploy,
            isolation=args.isolation,
            name=args.name,
            network=args.network,
            https=args.https,
            yes=args.yes,
            config_only=args.config_only,
        )
        return setup.setup(args.config, flags)
    if args.cmd == 'config' and args.action == 'edit':
        return init.edit(args.config)
    if args.cmd == 'update' and not args.pulled:
        try:
            config.load(args.config)
        except Failed:
            fresh_code_then_rerun()  # a config may use options only newer code knows: get that code first
    cfg = config.load(args.config)
    if args.cmd == 'doctor':
        return run_doctor(cfg)
    if args.cmd == 'disk' and args.action == 'list':
        return diskimages.show(cfg)
    if args.cmd == 'disk' and args.action == 'peek':
        return dict(diskimages.peek(cfg, args.person))
    if args.cmd == 'disk':
        archive = None if args.archive is None else args.archive or f'{cfg["data"]}/{diskimages.ARCHIVE}'
        return dict(diskimages.remove(cfg, args.person, args.yes, args.dry_run, archive))
    if args.cmd == 'install':
        return install.install(cfg, args.config, args.only, args.skip_images)
    if args.cmd == 'apply':
        return apply.apply(cfg, args.config, args.dry_run, args.stack, args.build, force=args.force)
    if args.cmd == 'secret' and args.action == 'set':
        return secret.set_secret(cfg, args.name)
    if args.cmd == 'secret':
        rows = secret.listing(cfg)
        if not OUT.json:
            for r in rows:
                print(f'{"set    " if r["set"] else "missing"} {r["name"]}: {r["about"]}')
        return {'secrets': rows}
    if args.cmd == 'agent' and args.action == 'adopt':
        return agents.adopt(cfg, args.id)
    if args.cmd == 'agent':
        return {'agents': agents.listing(cfg)}
    if args.cmd == 'cloudflare':
        cloudflare.setup(cfg, Plan(args.dry_run), args.config)
        return {}
    if args.cmd == 'backup':
        if args.action == 'run':
            return backup.run(cfg, args.config)
        if args.action == 'list':
            return {'backups': backup.listing(cfg)}
        return backup.restore(cfg, args.date, args.agent, args.yes)
    if args.cmd == 'images':
        unknown = set(args.names) - set(images.SOURCES)
        if unknown:
            raise Failed(f'unknown image {", ".join(sorted(unknown))}: choose from {", ".join(images.SOURCES)}')
        if args.action == 'build':
            images.build(cfg, Plan(False), args.names or None, force=True)
        else:
            images.pull(cfg, Plan(False), args.names or None)
        return {}
    if args.cmd == 'update':
        argv = [a for a in sys.argv[1:] if a != '--pulled']
        return update.update(
            cfg, args.config, args.scheduled, pulled=True if args.pulled else None, argv=argv, resume_now=args.resume
        )
    if args.cmd == 'status':
        return status.show(cfg)
    if args.cmd == 'host-agent':
        return hostagent.pair(cfg, args.label)
    if args.cmd == 'config':
        if not OUT.json:
            print(json.dumps(cfg, indent=2))
        return {'config': cfg}
    return {}


class DoctorFailed(Failed):
    def __init__(self, checks: list[Check]) -> None:
        super().__init__(f'{sum(ch["severity"] == "error" for ch in checks)} checks failed')
        self.result = {'checks': checks}


def fresh_code_then_rerun() -> None:
    """Fast-forward the checkout and re-run on the new code; a failed pull is only a note."""
    try:
        before, after = update.pull('main')
    except Failed as e:
        warn(f'not fetching the latest agentlab: {e}')
        return
    if before != after:
        say(f'agentlab {before} -> {after}; continuing with the new code')
        os.execv(sys.executable, [sys.executable, *sys.argv, '--pulled'])


def run_doctor(cfg: Cluster) -> dict[str, list[Check]]:
    checks = doctor.run_all(cfg)
    if not OUT.json:
        for ch in checks:
            mark = {'ok': 'ok  ', 'info': 'note', 'warning': 'warn', 'error': 'FAIL'}[ch['severity']]
            fix = f'\n       fix: {ch["fix"]}' if ch['fix'] else ''
            print(f'{mark} {ch["message"]}{fix}', flush=True)
    if any(ch['severity'] == 'error' for ch in checks):
        raise DoctorFailed(checks)
    return {'checks': checks}


def global_first(argv: list[str]) -> list[str]:
    """Move global options to the front, so `--json` works anywhere on the command line."""
    front: list[str] = []
    rest: list[str] = []
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == '--json' or a.startswith('--config='):
            front.append(a)
        elif a == '--config' and i + 1 < len(argv):
            front += argv[i : i + 2]
            i += 1
        else:
            rest.append(a)
        i += 1
    return front + rest


def main(argv: Sequence[str] | None = None) -> int:
    argv = global_first(sys.argv[1:] if argv is None else list(argv))
    args = parser().parse_args(argv)
    OUT.json = args.json
    result: Result = {}
    code, error = OK, ''
    try:
        privileges.elevate(args, argv)
        _lock = one_at_a_time(args)
        result = dispatch(args) or {}
    except Failed as e:
        code, error = e.code, str(e)
        result = getattr(e, 'result', {})
    except KeyboardInterrupt:
        code, error = 1, 'interrupted'
    if OUT.json:
        print(
            json.dumps(
                {
                    'ok': code == OK,
                    'exit': code,
                    'error': error,
                    'result': result,
                    'changes': OUT.changes,
                    'messages': OUT.messages,
                    'warnings': OUT.warnings,
                },
                indent=1,
            )
        )
    elif error:
        print(('needs action: ' if code == NEEDS else 'error: ') + error, file=sys.stderr)
    return code
