// The host agent ([host_agent]): T3 Code with Claude Code and Codex as root on the host, outside the containers, for
// admins. It runs the agent image's own processes (T3, the Accounts app, its queue, the account pool) under a
// supervisord of its own, so the hub shows it like an agent: its Sign-ins page, pool, connectors and pairing work the
// same way. Its sign-ins live only in its own root-only HOME and nothing it loads comes from a path a container can
// write. `apply` installs its tools and runs it as a systemd unit; turned off, the unit goes and its files stay.
import { serverArgs } from '@agentlab/queue';
import { mkdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HOST_AGENT_ADDRESS, HOST_AGENT_ID, type Cluster } from './config.ts';
import type { Checks } from './health.ts';
import { BUN, HOST_VALKEY, RELEASE } from './install.ts';
import * as render from './render.ts';
import {
  differs,
  exists,
  Failed,
  isDir,
  isFile,
  isObject,
  isRoot,
  needRoot,
  type Plan,
  REPO,
  run,
  say,
  str,
  warn,
  writeAtomic,
  writeIfChanged,
} from './util.ts';

export const UNIT = 'agentlab-host-agent.service';
export const UNIT_PATH = `/etc/systemd/system/${UNIT}`;
export const TOOLS_SCRIPT = join(REPO, 'host', 'hostagent', 'tools.sh');
export const WRAPPERS = ['agent-teamclaude']; // the image's scripts the Accounts app runs by name
export const TOOLS: Record<string, string> = {
  claude: '.local/bin/claude',
  codex: '.bun/bin/codex',
  t3: '.local/bin/t3',
  teamclaude: '.bun/bin/teamclaude',
  'mcp-remote': '.bun/bin/mcp-remote',
};
export const SIGN_INS: Record<string, string> = {
  claude: '.claude/.credentials.json',
  codex: '.codex/auth.json',
  gh: '.config/gh/hosts.yml',
};
export const POOL_CONFIG = '.config/teamclaude.json';
// Auto mode, never full permission bypass; written once, the Accounts app only ever edits its own keys after.
export const CLAUDE_SETTINGS = { permissions: { defaultMode: 'auto' } };
export const PAIR_TTL = '30m';

export interface HostAgentStatus {
  enabled: boolean;
  active: boolean;
  url: string;
  tools: Record<string, boolean>;
  signed_in: Record<string, boolean>;
}

export function folder(cfg: Cluster): string {
  return dirname(cfg.host_agent.home);
}

export function path(cfg: Cluster): string {
  const home = cfg.host_agent.home;
  return `${home}/.local/bin:${home}/.bun/bin:${folder(cfg)}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;
}

export function supervisorConf(cfg: Cluster): string {
  return `${folder(cfg)}/supervisord.conf`;
}

// Its own queue (the Accounts app's jobs), as an agent has one in its container: a socket only root reaches.
export function queueSocket(cfg: Cluster): string {
  return `${folder(cfg)}/run/queue.sock`;
}

export function queueDir(cfg: Cluster): string {
  return `${folder(cfg)}/queue`;
}

// What the image's processes read from the agent container's environment (render.agent), for the host.
export function environment(cfg: Cluster): Record<string, string> {
  const ha = cfg.host_agent;
  return {
    HOME: ha.home,
    PATH: path(cfg),
    AGENT_ID: HOST_AGENT_ID,
    AGENT_OWNER: cfg.auth.admins[0] ?? '',
    AGENT_WORKSPACE: ha.workspace,
    AGENT_SUPERVISOR_CONF: supervisorConf(cfg),
    AGENT_T3_URL: `http://${ha.address}:${ha.port}`,
    ACCOUNTS_BIND: HOST_AGENT_ADDRESS, // the edge network's side on the host: the hub reaches it there
    AGENTLAB_DOMAIN: cfg.domain,
    AGENTLAB_HUB_DOMAIN: render.hubAddress(cfg),
    AGENTLAB_PUBLISHED: `t3=${ha.port}`,
    AGENTLAB_PUBLISHED_HUB: cfg.hub.publish ? String(cfg.hub.publish) : '',
    AGENTLAB_AUTH_MODE: cfg.auth.mode,
    AGENTLAB_QUEUE: queueSocket(cfg),
    TEAMCLAUDE_DISABLE_AUTOUPDATE: '1',
    TZ: cfg.timezone,
  };
}

// The image's supervisord.conf, cut to what the host agent runs: T3, the Accounts app, its queue and the pool.
export function supervisord(cfg: Cluster): string {
  const ha = cfg.host_agent;
  const home = ha.home;
  const runDir = `${folder(cfg)}/run`;
  const env = Object.entries(environment(cfg))
    .map(([k, v]) => `${k}="${v}"`)
    .join(',');
  const valkey = serverArgs(queueSocket(cfg), queueDir(cfg))
    .map((a) => (a === '' ? '""' : a))
    .join(' ');
  return (
    '; agentlab: the host agent ([host_agent] in cluster.toml), written by agentctl apply.\n' +
    '[supervisord]\n' +
    'nodaemon=true\n' +
    `logfile=${home}/logs/supervisord.log\n` +
    `pidfile=${runDir}/supervisord.pid\n` +
    `environment=${env}\n` +
    '\n' +
    '[unix_http_server]\n' +
    `file=${runDir}/supervisor.sock\n` +
    'chmod=0700\n' +
    '\n' +
    '[rpcinterface:supervisor]\n' +
    'supervisor.rpcinterface_factory = supervisor.rpcinterface:make_main_rpcinterface\n' +
    '\n' +
    '[supervisorctl]\n' +
    `serverurl=unix://${runDir}/supervisor.sock\n` +
    '\n' +
    '[program:queue]\n' +
    `command=${HOST_VALKEY} ${valkey}\n` +
    'priority=10\n' +
    'autorestart=true\n' +
    `stdout_logfile=${home}/logs/queue.log\n` +
    'redirect_stderr=true\n' +
    '\n' +
    '[program:t3]\n' +
    `command=${home}/.local/bin/t3 serve --host ${ha.address} --port ${ha.port}\n` +
    `directory=${ha.workspace}\n` +
    'autorestart=true\n' +
    'startretries=1000\n' + // its address may come up after boot (a VPN's)
    `stdout_logfile=${home}/logs/t3.log\n` +
    'redirect_stderr=true\n' +
    '\n' +
    '[program:accounts]\n' +
    `command=${BUN} ${RELEASE}/apps/accounts/src/main.ts\n` +
    `directory=${ha.workspace}\n` +
    'autorestart=true\n' +
    'startretries=1000\n' + // the edge network's address exists once Docker has started
    `stdout_logfile=${home}/logs/accounts.log\n` +
    'redirect_stderr=true\n' +
    '\n' +
    '; Its own account pool (TeamClaude, 127.0.0.1:3456 on the host), started by the Accounts app once it holds an\n' +
    '; account, as in an agent.\n' +
    '[program:pool]\n' +
    `command=${folder(cfg)}/bin/agent-teamclaude server --headless\n` +
    'autostart=false\n' +
    'autorestart=true\n' +
    `stdout_logfile=${home}/logs/pool.log\n` +
    'stdout_logfile_maxbytes=5MB\n' +
    'redirect_stderr=true\n'
  );
}

export function unit(cfg: Cluster): string {
  const ha = cfg.host_agent;
  return (
    '# agentlab: the host agent ([host_agent] in cluster.toml), written by agentctl apply.\n' +
    '[Unit]\n' +
    `Description=agentlab: host agent (T3 on ${ha.address}:${ha.port})\n` +
    'Wants=network-online.target\n' +
    'After=network-online.target docker.service\n' +
    '\n' +
    '[Service]\n' +
    `ExecStart=/usr/bin/supervisord -n -c ${supervisorConf(cfg)}\n` +
    'Restart=always\n' +
    'RestartSec=5\n' +
    'Nice=5\n' +
    'KillMode=mixed\n' +
    'TimeoutStopSec=30\n' +
    '\n' +
    '[Install]\n' +
    'WantedBy=multi-user.target\n'
  );
}

export function url(cfg: Cluster): string {
  return `http://${cfg.domain}:${cfg.host_agent.port}`;
}

export function missingTools(home: string): string[] {
  return Object.entries(TOOLS)
    .filter(([, rel]) => !exists(`${home}/${rel}`))
    .map(([name]) => name);
}

// Each sign-in, its own or through its pool (an account in TeamClaude counts for Claude or Codex).
export function signedIn(home: string): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const [name, rel] of Object.entries(SIGN_INS)) out[name] = isFile(`${home}/${rel}`);
  let accounts: unknown[] = [];
  try {
    const got: unknown = JSON.parse(readFileSync(`${home}/${POOL_CONFIG}`, 'utf8'));
    const list = isObject(got) ? got['accounts'] : undefined;
    accounts = Array.isArray(list) ? (list as unknown[]) : [];
  } catch {
    accounts = [];
  }
  for (const a of accounts) {
    if (isObject(a) && !a['disabled']) out[a['provider'] === 'codex' ? 'codex' : 'claude'] = true;
  }
  return out;
}

export const host = {
  unitPath: UNIT_PATH,
  active: (): boolean => run(['systemctl', 'is-active', '-q', UNIT], { check: false })[0] === 0,
  insideUnit: (): boolean => inHostAgentCgroup(),
};

function realpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function lexists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

// Make the host match [host_agent]: on, its folders, tools, settings and running unit; off, no unit.
export async function ensure(cfg: Cluster, plan: Plan): Promise<void> {
  const ha = cfg.host_agent;
  if (!ha.enabled) {
    if (exists(host.unitPath))
      await plan.do(`turn the host agent off (its files stay in ${folder(cfg)})`, null, remove);
    return;
  }
  for (const f of [folder(cfg), ha.home, ha.workspace, `${folder(cfg)}/bin`, `${folder(cfg)}/run`, queueDir(cfg)]) {
    if (!isDir(f)) await plan.do(`create ${f}`, null, () => mkdirSync(f, { recursive: true, mode: 0o700 }));
  }
  for (const name of WRAPPERS) {
    const link = `${folder(cfg)}/bin/${name}`;
    const target = join(REPO, 'image', name);
    if (realpath(link) !== realpath(target)) {
      await plan.do(`link ${name} for the host agent`, null, () => {
        if (lexists(link)) unlinkSync(link);
        symlinkSync(target, link);
      });
    }
  }
  const missing = missingTools(ha.home);
  if (missing.length)
    await plan.do(`install the host agent's ${missing.join(', ')}`, null, () => {
      installTools(cfg);
    });
  const settings = `${ha.home}/.claude/settings.json`;
  if (!exists(settings)) {
    const text = `${JSON.stringify(CLAUDE_SETTINGS, null, 2)}\n`;
    await plan.do("set the host agent's Claude Code to auto mode", null, () => {
      writeAtomic(settings, text, 0o600);
    });
  }
  const conf = supervisorConf(cfg);
  const text = unit(cfg);
  const confChanged = differs(conf, supervisord(cfg));
  const unitChanged = differs(host.unitPath, text);
  if (confChanged) await plan.do(`write ${conf}`, null, () => writeIfChanged(conf, supervisord(cfg), 0o600));
  if (unitChanged)
    await plan.do(`write ${UNIT}`, null, () => {
      writeUnit(text);
    });
  if (!(confChanged || unitChanged || !host.active())) return;
  if (host.insideUnit()) {
    // run from the host agent's own terminal: restarting it now would kill this agentctl before it is done
    await plan.do(
      `restart the host agent (T3 on ${ha.address}:${ha.port}) once this agentctl exits`,
      restartAfterExit(process.pid),
    );
    return;
  }
  await plan.do(`start the host agent (T3 on ${ha.address}:${ha.port})`, ['systemctl', 'restart', UNIT]);
}

// A transient unit, outside the host agent's cgroup, that restarts the host agent once process pid is gone.
export function restartAfterExit(pid: number): string[] {
  return [
    'systemd-run',
    '--collect',
    '--quiet',
    `--unit=agentlab-host-agent-restart-${pid}`,
    '--description=agentlab: restart the host agent after agentctl',
    'sh',
    '-c',
    `while kill -0 ${pid} 2>/dev/null; do sleep 1; done; exec systemctl restart ${UNIT}`,
  ];
}

// Whether this process runs in the host agent's unit (its T3 terminal, its Claude Code).
function inHostAgentCgroup(): boolean {
  try {
    return readFileSync('/proc/self/cgroup', 'utf8')
      .split('\n')
      .some((line) => line.endsWith(`/${UNIT}`) || line.includes(`/${UNIT}/`));
  } catch {
    return false;
  }
}

function writeUnit(text: string): void {
  writeAtomic(host.unitPath, text);
  run(['systemctl', 'daemon-reload']);
  run(['systemctl', 'enable', '-q', UNIT]);
}

function remove(): void {
  run(['systemctl', 'disable', '-q', '--now', UNIT], { check: false });
  unlinkSync(host.unitPath);
  run(['systemctl', 'daemon-reload']);
}

// The vendors' installers into its HOME; a failure is a warning, the rest of apply goes on.
function installTools(cfg: Cluster): void {
  const home = cfg.host_agent.home;
  const env = { ...process.env, HOME: home, PATH: path(cfg), BUN_INSTALL: `${home}/.bun` };
  const [rc, out] = run(['bash', TOOLS_SCRIPT], { check: false, env, cwd: home });
  for (const line of out.split('\n')) if (line.startsWith('changed') || line.startsWith('FAILED')) say(`  ${line}`);
  if (rc) warn(`the host agent's tools are not all installed (exit ${rc}): see ${home}/logs, then apply again`);
}

export const pairing = {
  // `t3 auth pairing create` run as the host agent: [exit code, stdout, stderr]
  create: (cfg: Cluster, label: string): [number, string, string] => {
    const ha = cfg.host_agent;
    const p = Bun.spawnSync(
      ['t3', 'auth', 'pairing', 'create', '--json', '--ttl', PAIR_TTL, '--label', label, '--base-url', url(cfg)],
      { env: { ...process.env, HOME: ha.home, PATH: path(cfg) }, cwd: ha.workspace, stdout: 'pipe', stderr: 'pipe' },
    );
    return [p.exitCode, p.stdout.toString(), p.stderr.toString()];
  },
};

// A one-time T3 pairing link from the host's shell (the hub's Pair button does the same for admins).
export function pair(cfg: Cluster, label: string): { url: string; expires: string } {
  needRoot('agentctl host-agent pair');
  if (!cfg.host_agent.enabled) {
    throw new Failed('the host agent is off: set [host_agent] enabled = true, then agentctl apply');
  }
  const [code, out, err] = pairing.create(cfg, label || 'host agent');
  let made: Record<string, unknown> = {};
  if (code === 0 && out.includes('{')) {
    try {
      const got: unknown = JSON.parse(out.slice(out.indexOf('{')));
      if (isObject(got)) made = got;
    } catch {
      made = {};
    }
  }
  const text = (k: string): string => (typeof made[k] === 'string' ? made[k] : '');
  const token = text('token') || text('credential');
  if (!token) throw new Failed(`T3 could not make a pairing link: ${(out + err).slice(-200)}`);
  const link = text('pairUrl') || text('url') || `${url(cfg)}/pair#token=${token}`;
  say(`Open this on the device to pair (one use, ${PAIR_TTL}): ${link}`);
  return { url: link, expires: str(made['expiresAt']) };
}

export function collect(cfg: Cluster): HostAgentStatus {
  const ha = cfg.host_agent;
  const on = ha.enabled;
  const missing = on ? missingTools(ha.home) : [];
  return {
    enabled: on,
    active: on && host.active(),
    url: on ? url(cfg) : '',
    tools: on ? Object.fromEntries(Object.keys(TOOLS).map((name) => [name, !missing.includes(name)])) : {},
    signed_in: on ? signedIn(ha.home) : {},
  };
}

export function checks(cfg: Cluster, c: Checks): void {
  const ha = cfg.host_agent;
  if (!ha.enabled) {
    if (exists(host.unitPath))
      c.add('host-agent', false, `${UNIT} is installed but [host_agent] is off`, 'agentctl apply', 'warning');
    return;
  }
  c.add(
    'host-agent',
    host.active(),
    `host agent: T3 on ${ha.address}:${ha.port}`,
    `agentctl apply; then journalctl -u ${UNIT}`,
  );
  if (!isRoot()) {
    c.sudo('host-agent-home', "the host agent's tools and sign-ins (its home is root's)");
    return;
  }
  const missing = missingTools(ha.home);
  c.add(
    'host-agent-tools',
    !missing.length,
    missing.length ? `host agent misses ${missing.join(', ')}` : 'host agent tools installed',
    `agentctl apply (installer logs in ${ha.home}/logs)`,
  );
  const out = Object.entries(signedIn(ha.home))
    .filter(([, ok]) => !ok)
    .map(([name]) => name);
  c.add(
    'host-agent-sign-ins',
    !out.length,
    out.length ? `host agent is not signed in to ${out.join(', ')}` : 'host agent is signed in',
    'an admin signs it in on the hub: Agents → host → Sign-ins',
    'warning',
  );
  if (cfg.auth.mode === 'tailscale') {
    c.add(
      'host-agent-reach',
      true,
      `host agent: who reaches port ${ha.port} is the tailnet policy's call; T3 answers paired devices only`,
    );
  }
}
