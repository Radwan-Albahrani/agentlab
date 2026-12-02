"""The host agent ([host_agent]): T3 Code with Claude Code and Codex as root on the host, outside the containers, for
admins. It runs the agent image's own processes (T3, the Accounts app, the account pool) under a supervisord of its
own, so the hub shows it like an agent: its Sign-ins page, pool, connectors and pairing work the same way. Its sign-ins
live only in its own root-only HOME and nothing it loads comes from a path a container can write. `apply` installs its
tools and runs it as a systemd unit; turned off, the unit goes and its files stay."""

import functools
import json
import os
import subprocess
from typing import TypedDict

from . import config, render
from .config import Cluster
from .health import Checks
from .util import REPO, Failed, Plan, differs, is_root, need_root, run, say, warn, write_atomic, write_if_changed

UNIT = 'agentlab-host-agent.service'
UNIT_PATH = f'/etc/systemd/system/{UNIT}'
TOOLS_SCRIPT = os.path.join(REPO, 'host', 'hostagent', 'tools.sh')
ACCOUNTS_APP = os.path.join(REPO, 'image', 'accounts', 'app.py')
WRAPPERS = ('agent-teamclaude',)  # the image's scripts the Accounts app runs by name
TOOLS = {
    'claude': '.local/bin/claude',
    'codex': '.bun/bin/codex',
    't3': '.local/bin/t3',
    'teamclaude': '.bun/bin/teamclaude',
    'mcp-remote': '.bun/bin/mcp-remote',
}
SIGN_INS = {'claude': '.claude/.credentials.json', 'codex': '.codex/auth.json', 'gh': '.config/gh/hosts.yml'}
POOL_CONFIG = '.config/teamclaude.json'
# Auto mode, never full permission bypass; written once, the Accounts app only ever edits its own keys after.
CLAUDE_SETTINGS = {'permissions': {'defaultMode': 'auto'}}
PAIR_TTL = '30m'


class HostAgentStatus(TypedDict):
    enabled: bool
    active: bool
    url: str
    tools: dict[str, bool]
    signed_in: dict[str, bool]


def folder(cfg: Cluster) -> str:
    return os.path.dirname(cfg['host_agent']['home'])


def path(cfg: Cluster) -> str:
    home = cfg['host_agent']['home']
    return f'{home}/.local/bin:{home}/.bun/bin:{folder(cfg)}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'


def supervisor_conf(cfg: Cluster) -> str:
    return f'{folder(cfg)}/supervisord.conf'


def environment(cfg: Cluster) -> dict[str, str]:
    """What the image's processes read from the agent container's environment (render.agent), for the host."""
    ha = cfg['host_agent']
    return {
        'HOME': ha['home'],
        'PATH': path(cfg),
        'AGENT_ID': config.HOST_AGENT_ID,
        'AGENT_OWNER': cfg['auth']['admins'][0],
        'AGENT_WORKSPACE': ha['workspace'],
        'AGENT_SUPERVISOR_CONF': supervisor_conf(cfg),
        'AGENT_T3_URL': f'http://{ha["address"]}:{ha["port"]}',
        'ACCOUNTS_BIND': config.HOST_AGENT_ADDRESS,  # the edge network's side on the host: the hub reaches it there
        'AGENTLAB_DOMAIN': cfg['domain'],
        'AGENTLAB_HUB_DOMAIN': render.hub_address(cfg),
        'AGENTLAB_PUBLISHED': f't3={ha["port"]}',
        'AGENTLAB_PUBLISHED_HUB': str(cfg['hub']['publish'] or ''),
        'AGENTLAB_AUTH_MODE': cfg['auth']['mode'],
        'TEAMCLAUDE_DISABLE_AUTOUPDATE': '1',
        'TZ': cfg['timezone'],
    }


def supervisord(cfg: Cluster) -> str:
    """The image's supervisord.conf, cut to what the host agent runs: T3, the Accounts app and the account pool."""
    ha, home, run_dir = cfg['host_agent'], cfg['host_agent']['home'], f'{folder(cfg)}/run'
    env = ','.join(f'{k}="{v}"' for k, v in environment(cfg).items())
    return (
        '; agentlab: the host agent ([host_agent] in cluster.toml), written by agentctl apply.\n'
        '[supervisord]\n'
        'nodaemon=true\n'
        f'logfile={home}/logs/supervisord.log\n'
        f'pidfile={run_dir}/supervisord.pid\n'
        f'environment={env}\n'
        '\n'
        '[unix_http_server]\n'
        f'file={run_dir}/supervisor.sock\n'
        'chmod=0700\n'
        '\n'
        '[rpcinterface:supervisor]\n'
        'supervisor.rpcinterface_factory = supervisor.rpcinterface:make_main_rpcinterface\n'
        '\n'
        '[supervisorctl]\n'
        f'serverurl=unix://{run_dir}/supervisor.sock\n'
        '\n'
        '[program:t3]\n'
        f'command={home}/.local/bin/t3 serve --host {ha["address"]} --port {ha["port"]}\n'
        f'directory={ha["workspace"]}\n'
        'autorestart=true\n'
        'startretries=1000\n'  # its address may come up after boot (a VPN's)
        f'stdout_logfile={home}/logs/t3.log\n'
        'redirect_stderr=true\n'
        '\n'
        '[program:accounts]\n'
        f'command=/usr/bin/python3 {ACCOUNTS_APP}\n'
        f'directory={ha["workspace"]}\n'
        'autorestart=true\n'
        'startretries=1000\n'  # the edge network's address exists once Docker has started
        f'stdout_logfile={home}/logs/accounts.log\n'
        'redirect_stderr=true\n'
        '\n'
        '; Its own account pool (TeamClaude, 127.0.0.1:3456 on the host), started by the Accounts app once it holds an\n'
        '; account, as in an agent.\n'
        '[program:pool]\n'
        f'command={folder(cfg)}/bin/agent-teamclaude server --headless\n'
        'autostart=false\n'
        'autorestart=true\n'
        f'stdout_logfile={home}/logs/pool.log\n'
        'stdout_logfile_maxbytes=5MB\n'
        'redirect_stderr=true\n'
    )


def unit(cfg: Cluster) -> str:
    ha = cfg['host_agent']
    return (
        '# agentlab: the host agent ([host_agent] in cluster.toml), written by agentctl apply.\n'
        '[Unit]\n'
        f'Description=agentlab: host agent (T3 on {ha["address"]}:{ha["port"]})\n'
        'Wants=network-online.target\n'
        'After=network-online.target docker.service\n'
        '\n'
        '[Service]\n'
        f'ExecStart=/usr/bin/supervisord -n -c {supervisor_conf(cfg)}\n'
        'Restart=always\n'
        'RestartSec=5\n'
        'Nice=5\n'
        'KillMode=mixed\n'
        'TimeoutStopSec=30\n'
        '\n'
        '[Install]\n'
        'WantedBy=multi-user.target\n'
    )


def url(cfg: Cluster) -> str:
    return f'http://{cfg["domain"]}:{cfg["host_agent"]["port"]}'


def missing_tools(home: str) -> list[str]:
    return [name for name, rel in TOOLS.items() if not os.path.exists(f'{home}/{rel}')]


def signed_in(home: str) -> dict[str, bool]:
    """Each sign-in, its own or through its pool (an account in TeamClaude counts for Claude or Codex)."""
    out = {name: os.path.isfile(f'{home}/{rel}') for name, rel in SIGN_INS.items()}
    try:
        with open(f'{home}/{POOL_CONFIG}', encoding='utf-8') as f:
            accounts = json.load(f).get('accounts') or []
    except (OSError, ValueError, AttributeError):
        accounts = []
    for a in accounts:
        if isinstance(a, dict) and not a.get('disabled'):
            out['codex' if a.get('provider') == 'codex' else 'claude'] = True
    return out


def _active() -> bool:
    return run(['systemctl', 'is-active', '-q', UNIT], check=False)[0] == 0


def ensure(cfg: Cluster, plan: Plan) -> None:
    """Make the host match [host_agent]: on, its folders, tools, settings and running unit; off, no unit."""
    ha = cfg['host_agent']
    if not ha['enabled']:
        if os.path.exists(UNIT_PATH):
            plan.do(f'turn the host agent off (its files stay in {folder(cfg)})', fn=_remove)
        return
    for f in (folder(cfg), ha['home'], ha['workspace'], f'{folder(cfg)}/bin', f'{folder(cfg)}/run'):
        if not os.path.isdir(f):
            plan.do(f'create {f}', fn=functools.partial(os.makedirs, f, mode=0o700, exist_ok=True))
    for name in WRAPPERS:
        link, target = f'{folder(cfg)}/bin/{name}', os.path.join(REPO, 'image', name)
        if os.path.realpath(link) != os.path.realpath(target):
            plan.do(f'link {name} for the host agent', fn=functools.partial(_link, link, target))
    missing = missing_tools(ha['home'])
    if missing:
        plan.do(f"install the host agent's {', '.join(missing)}", fn=lambda: _install_tools(cfg))
    settings = f'{ha["home"]}/.claude/settings.json'
    if not os.path.exists(settings):
        text = json.dumps(CLAUDE_SETTINGS, indent=2) + '\n'
        plan.do("set the host agent's Claude Code to auto mode", fn=lambda: write_atomic(settings, text, 0o600))
    conf, text = supervisor_conf(cfg), unit(cfg)
    restart = differs(conf, supervisord(cfg)) or differs(UNIT_PATH, text)
    if differs(conf, supervisord(cfg)):
        plan.do(f'write {conf}', fn=lambda: write_if_changed(conf, supervisord(cfg), 0o600))
    if differs(UNIT_PATH, text):
        plan.do(f'write {UNIT}', fn=lambda: _write_unit(text))
    if restart or not _active():
        plan.do(f'start the host agent (T3 on {ha["address"]}:{ha["port"]})', ['systemctl', 'restart', UNIT])


def _link(link: str, target: str) -> None:
    if os.path.lexists(link):
        os.unlink(link)
    os.symlink(target, link)


def _write_unit(text: str) -> None:
    write_atomic(UNIT_PATH, text)
    run(['systemctl', 'daemon-reload'])
    run(['systemctl', 'enable', '-q', UNIT])


def _remove() -> None:
    run(['systemctl', 'disable', '-q', '--now', UNIT], check=False)
    os.unlink(UNIT_PATH)
    run(['systemctl', 'daemon-reload'])


def _install_tools(cfg: Cluster) -> None:
    """The vendors' installers into its HOME; a failure is a warning, the rest of apply goes on."""
    home = cfg['host_agent']['home']
    env = {**os.environ, 'HOME': home, 'PATH': path(cfg), 'BUN_INSTALL': f'{home}/.bun'}
    p = subprocess.run(['bash', TOOLS_SCRIPT], env=env, cwd=home, capture_output=True, text=True, check=False)
    for line in (p.stdout + p.stderr).splitlines():
        if line.startswith(('changed', 'FAILED')):
            say(f'  {line}')
    if p.returncode:
        warn(f"the host agent's tools are not all installed (exit {p.returncode}): see {home}/logs, then apply again")


def pair(cfg: Cluster, label: str) -> dict[str, str]:
    """A one-time T3 pairing link from the host's shell (the hub's Pair button does the same for admins)."""
    need_root('agentctl host-agent pair')
    ha = cfg['host_agent']
    if not ha['enabled']:
        raise Failed('the host agent is off: set [host_agent] enabled = true, then agentctl apply')
    cmd = ['t3', 'auth', 'pairing', 'create', '--json', '--ttl', PAIR_TTL, '--label', label or 'host agent']
    p = subprocess.run(
        [*cmd, '--base-url', url(cfg)],
        env={**os.environ, 'HOME': ha['home'], 'PATH': path(cfg)},
        cwd=ha['workspace'],
        capture_output=True,
        text=True,
        check=False,
    )
    out = p.stdout
    try:
        made = json.loads(out[out.index('{') :]) if p.returncode == 0 else {}
    except ValueError:
        made = {}
    token = made.get('token') or made.get('credential') or ''
    if not token:
        raise Failed(f'T3 could not make a pairing link: {(out + p.stderr)[-200:]}')
    link = made.get('pairUrl') or made.get('url') or f'{url(cfg)}/pair#token={token}'
    say(f'Open this on the device to pair (one use, {PAIR_TTL}): {link}')
    return {'url': link, 'expires': str(made.get('expiresAt', ''))}


def collect(cfg: Cluster) -> HostAgentStatus:
    ha = cfg['host_agent']
    on = ha['enabled']
    return {
        'enabled': on,
        'active': on and _active(),
        'url': url(cfg) if on else '',
        'tools': {name: name not in missing_tools(ha['home']) for name in TOOLS} if on else {},
        'signed_in': signed_in(ha['home']) if on else {},
    }


def checks(cfg: Cluster, c: Checks) -> None:
    ha = cfg['host_agent']
    if not ha['enabled']:
        if os.path.exists(UNIT_PATH):
            c.add('host-agent', False, f'{UNIT} is installed but [host_agent] is off', 'agentctl apply', 'warning')
        return
    c.add(
        'host-agent',
        _active(),
        f'host agent: T3 on {ha["address"]}:{ha["port"]}',
        f'agentctl apply; then journalctl -u {UNIT}',
    )
    if not is_root():
        c.sudo('host-agent-home', "the host agent's tools and sign-ins (its home is root's)")
        return
    missing = missing_tools(ha['home'])
    c.add(
        'host-agent-tools',
        not missing,
        'host agent tools installed' if not missing else f'host agent misses {", ".join(missing)}',
        f'agentctl apply (installer logs in {ha["home"]}/logs)',
    )
    out = [name for name, ok in signed_in(ha['home']).items() if not ok]
    c.add(
        'host-agent-sign-ins',
        not out,
        'host agent is signed in' if not out else f'host agent is not signed in to {", ".join(out)}',
        'an admin signs it in on the hub: Agents → host → Sign-ins',
        'warning',
    )
    if cfg['auth']['mode'] == 'tailscale':
        c.add(
            'host-agent-reach',
            True,
            f"host agent: who reaches port {ha['port']} is the tailnet policy's call; T3 answers paired devices only",
        )
