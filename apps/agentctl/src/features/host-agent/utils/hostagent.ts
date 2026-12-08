// The host agent ([host_agent]): T3 Code with Claude Code and Codex as root on the host, outside the containers, for
// admins. It runs the agent image's own processes (T3, the Accounts app, its queue, the account pool) under a
// supervisord of its own, so the hub shows it like an agent: its Sign-ins page, pool, connectors and pairing work the
// same way. Its sign-ins live only in its own root-only HOME and nothing it loads comes from a path a container can
// write. `apply` installs its tools and runs it as a systemd unit; turned off, the unit goes and its files stay.
import { hubAddress } from '@agentlab/platform/cluster';
import { replaceLink } from '@agentlab/platform/files';
import { serverArgs } from '@agentlab/platform/queue';
import type { Call, Input, Output } from '@agentlab/core';
import { accounts, KEY_HEADER } from '@agentlab/core/accounts';
import { runtime, type Project } from '@agentlab/core/runtime';
import { answer, curl } from '@agentlab/platform/rpc/curl';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { builder, buildArgs, builds, codeIndexVersion, names, release, render } from '../../stacks/index.ts';
import { HOST_AGENT_ADDRESS, HOST_AGENT_ID, type Cluster, type HostAgentProject } from '../../../utils/config.ts';
import type { Checks } from '../../stacks/index.ts';
import { BUN, HOST_VALKEY, RELEASE } from '../../setup/index.ts';
import * as verified from '../../../utils/verified.ts';
import {
  clock,
  differs,
  exists,
  Failed,
  isDir,
  isFile,
  isObject,
  isRoot,
  type Json,
  loadObject,
  needRoot,
  OUT,
  Plan,
  readText,
  REPO,
  run,
  say,
  warn,
  writeAtomic,
} from '../../../utils/util.ts';

export const UNIT = 'agentlab-host-agent.service';
export const UNIT_PATH = `/etc/systemd/system/${UNIT}`;
// The agents' memory pool: the host agent runs in it, and so do the containers it starts.
export const POOL_SLICE = 'agentlab.slice';
// Set the slice by hand before the unit did; apply removes this one file.
export const DROP_IN_PATH = `/etc/systemd/system/${UNIT}.d/10-agents-pool.conf`;
export const CODEX_REQUIREMENTS = '/etc/codex/requirements.toml';
export const DOCKER = '/usr/bin/docker';
export const TOOLS_SCRIPT = join(REPO, 'host', 'hostagent', 'tools.sh');
export const CODE_INDEX_SCRIPT = join(REPO, 'host', 'hostagent', 'codebase-memory.sh');
export const WRAPPERS = ['agent-teamclaude', 'use-t3-threads']; // the image's scripts it runs by name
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
// In its HOME: where its tools read their settings and the context file's pointer.
export const T3_SETTINGS = '.t3/userdata/settings.json';
export const T3_DB = '.t3/userdata/statev2.sqlite';
export const GITCONFIG = '.gitconfig';
export const CLAUDE_MD = '.claude/CLAUDE.md';
export const AGENTS_MD = '.codex/AGENTS.md';
export const APPLIED = 'applied.json'; // in its folder: what agentctl last set in its T3

export interface HostAgentStatus {
  enabled: boolean;
  active: boolean;
  url: string;
  full_url: string;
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

// Its code index's codebase-memory-mcp (the Accounts app's AGENT_CODEBASE_MEMORY): a folder per version, the pinned one
// linked from its bin only once it is installed, so its Claude Code and Codex never get a server that isn't there.
export function codeIndexLink(cfg: Cluster): string {
  return `${folder(cfg)}/bin/codebase-memory-mcp`;
}

export function codeIndexDir(cfg: Cluster, version: string): string {
  return `${folder(cfg)}/codebase-memory-mcp/${version}`;
}

// Its code index's indexes and settings (CBM_CACHE_DIR). codebase-memory-mcp refuses a cache under a folder neither
// root nor its user owns, and the host agent's HOME may sit under one (data = "/opt/homelab", owned by its person), so
// the cache lives in a folder root owns all the way up.
export const CODE_INDEX_CACHE = '/var/cache/agentlab/host-agent/codebase-memory-mcp';

// The first folder from `dir` up that neither root nor `uid` owns, with its owner; null when every one is fine.
export function foreignOwner(dir: string, uid = 0): { path: string; uid: number } | null {
  for (let p = resolvePath(dir); ; p = dirname(p)) {
    try {
      const owner = statSync(p).uid;
      if (owner !== 0 && owner !== uid) return { path: p, uid: owner };
    } catch {
      // not there yet: codebase-memory-mcp creates it
    }
    if (p === dirname(p)) return null;
  }
}

// Why codebase-memory-mcp can't keep its settings in `cache`, or ''.
export function codeIndexCacheProblem(cache: string, out: string): string {
  const foreign = foreignOwner(cache);
  const why = foreign ? `: ${foreign.path} is owned by uid ${foreign.uid}, and it takes only folders root owns` : '';
  return `codebase-memory-mcp refuses its cache ${cache} (${out.trim().slice(0, 120) || 'no output'})${why}`;
}

// The code index before it (repowise): its folder of versions and its link, removed once the new one is linked.
export function oldCodeIndex(cfg: Cluster): string[] {
  return [`${folder(cfg)}/bin/repowise`, `${folder(cfg)}/repowise`];
}

// The public keys its Accounts app checks the owner's approvals with (an agent's read-only mount, apply.approvalKeys).
export function approversDir(cfg: Cluster): string {
  return `${cfg.data}/${render.APPROVERS_DIR}/${HOST_AGENT_ID}`;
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
    AGENTLAB_HUB_DOMAIN: hubAddress(cfg),
    AGENTLAB_PUBLISHED: `t3=${ha.port}`,
    AGENTLAB_PUBLISHED_HUB: cfg.hub.publish ? String(cfg.hub.publish) : '',
    AGENTLAB_AUTH_MODE: cfg.auth.mode,
    AGENTLAB_QUEUE: queueSocket(cfg),
    AGENT_CODEBASE_MEMORY: codeIndexLink(cfg),
    CBM_CACHE_DIR: host.codeIndexCache,
    AGENT_APPROVERS: approversDir(cfg),
    TEAMCLAUDE_DISABLE_AUTOUPDATE: '1',
    TZ: cfg.timezone,
    ...builder.env(cfg), // its builds and checks' caches in the agents' pool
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
    `command=${BUN} ${RELEASE}/${release.entry('accounts')}\n` +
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

// Its docker, in its bin (on its PATH before /usr/bin): a container it runs or creates joins the agents' pool.
export function dockerShimPath(cfg: Cluster): string {
  return `${folder(cfg)}/bin/docker`;
}

// What a container the host agent starts gets: the agents' pool, its own ceiling with no swap, and the OOM killer's
// first pick should the host run short anyway.
export const SHIM_CAP = `--cgroup-parent=${POOL_SLICE} --memory=6g --memory-swap=6g --oom-score-adj=800`;

export function dockerShim(): string {
  const pool = SHIM_CAP; // a container's memory flag given after these wins, so the host agent can still ask for more
  return (
    '#!/bin/bash\n' +
    `# agentlab: the host agent's docker, written by agentctl apply: containers it creates join ${POOL_SLICE},\n` +
    '# capped at 6 GB with no swap.\n' +
    'case "$1" in\n' +
    `  run|create) cmd=$1; shift; exec ${DOCKER} "$cmd" ${pool} "$@" ;;\n` +
    '  container)\n' +
    '    case "$2" in\n' +
    `      run|create) cmd=$2; shift 2; exec ${DOCKER} container "$cmd" ${pool} "$@" ;;\n` +
    '    esac ;;\n' +
    'esac\n' +
    "# builds run in BuildKit's own container, outside the memory pool\n" +
    `exec ${DOCKER} "$@"\n`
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
    'StartLimitIntervalSec=0\n' +
    '\n' +
    '[Service]\n' +
    `ExecStart=/usr/bin/supervisord -n -c ${supervisorConf(cfg)}\n` +
    `Slice=${POOL_SLICE}\n` +
    `CPUWeight=${ha.cpu_weight}\n` +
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

// On the full name: a paired app keeps this address, so it must not depend on the device's search domains.
export function url(cfg: Cluster): string {
  return `http://${cfg.domain}:${cfg.host_agent.port}`;
}

// What people are shown: on the short tailnet name when there is one.
export function shortUrl(cfg: Cluster): string {
  return `http://${cfg.short_host || cfg.domain}:${cfg.host_agent.port}`;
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
  dropInPath: DROP_IN_PATH,
  codexRequirements: CODEX_REQUIREMENTS,
  codeIndexCache: CODE_INDEX_CACHE,
  active: (): boolean => run(['systemctl', 'is-active', '-q', UNIT], { check: false })[0] === 0,
  // the cgroup its running processes are in ('' when stopped), e.g. /agentlab.slice/agentlab-host-agent.service
  cgroup: (): string => {
    const [rc, out] = run(['systemctl', 'show', '-p', 'ControlGroup', '--value', UNIT], { check: false });
    return rc ? '' : out.trim();
  },
  insideUnit: (): boolean => inHostAgentCgroup(),
  // whether its Accounts process started before the release it runs from was switched (a deploy since)
  accountsStale: (cfg: Cluster): boolean => {
    const [rc, out] = run(['supervisorctl', '-c', supervisorConf(cfg), 'pid', 'accounts'], { check: false });
    const pid = Number(out.trim());
    if (rc || !Number.isInteger(pid) || pid <= 0) return false;
    try {
      return statSync(`/proc/${pid}`).ctimeMs < lstatSync(RELEASE).mtimeMs;
    } catch {
      return false;
    }
  },
  // the projects in its T3, [] while its Accounts app can't say (before T3 has a database)
  projects: (cfg: Cluster): LiveProject[] => {
    try {
      return askAccounts(cfg, runtime.projects, {}).projects;
    } catch {
      return [];
    }
  },
  // host/hostagent/codebase-memory.sh into `dir`; '' or why it failed
  installCodeIndex: (cfg: Cluster, dir: string): string => {
    const { CBM_VERSION, CBM_SHA256 } = buildArgs(builds(cfg));
    const env = { ...process.env, CBM_VERSION, CBM_SHA256 };
    const [rc, out] = run(['bash', CODE_INDEX_SCRIPT, dir], { check: false, env, cwd: folder(cfg) });
    return rc ? `exit ${rc}: ${out.trim().slice(-300)}` : '';
  },
  // what `bin --version` prints, or null when it is missing or does not run
  codeIndexVersion: (bin: string): string | null => {
    if (!exists(bin)) return null;
    try {
      const [rc, out] = run([bin, '--version'], { check: false, timeout: 60 });
      return rc ? null : out.trim();
    } catch {
      return null; // timed out
    }
  },
  // why `bin` can't keep its settings in its cache, or '': run with the environment its Accounts app gives it (`env`,
  // its HOME and CBM_CACHE_DIR), as a check outside it has no HOME (reading one creates the cache when it is missing)
  codeIndexCacheRefused: (bin: string, env: Record<string, string>): string => {
    if (!exists(bin)) return '';
    const cache = env['CBM_CACHE_DIR'] ?? '';
    try {
      const [rc, out] = run([bin, 'config', 'get', 'auto_index'], {
        check: false,
        timeout: 60,
        env: { ...process.env, ...env },
      });
      return rc ? codeIndexCacheProblem(cache, out) : '';
    } catch {
      return ''; // timed out: the version check says so
    }
  },
  // every container's writable bind mounts (none when Docker doesn't answer)
  dockerMounts: (): string[] => {
    const [rc, ids] = run(['docker', 'ps', '-aq'], { check: false });
    if (rc || !ids.trim()) return [];
    const format = '{{range .Mounts}}{{if and .RW (eq .Type "bind")}}{{println .Source}}{{end}}{{end}}';
    const [code, out] = run(['docker', 'inspect', '--format', format, ...ids.split(/\s+/).filter(Boolean)], {
      check: false,
    });
    return code ? [] : out.split('\n').filter((l) => l.startsWith('/'));
  },
  // a T3 project of the host agent's own, through its Accounts app
  addProject: (cfg: Cluster, p: HostAgentProject): Promise<void> => {
    try {
      askAccounts(cfg, runtime.addProject, { title: p.name, path: p.path });
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(new Failed(`T3 did not add ${p.name}: ${error instanceof Error ? error.message : ''}`));
    }
  },
};

// One call into the host agent's Accounts app, which listens on the host's side of the edge network: its answer, or
// the CallError it gave.
export function askAccounts<C extends Call>(cfg: Cluster, spec: C, input: Input<C>, timeoutS = 60): Output<C> {
  const key = (readText(`${cfg.data}/${render.ACCOUNTS_KEYS_DIR}/${HOST_AGENT_ID}.key`) ?? '').trim();
  const base = `http://${HOST_AGENT_ADDRESS}:${render.PORTS.accounts}`;
  const asked = curl(spec, input, base, { [KEY_HEADER]: key }, timeoutS);
  const [rc, out] = run(asked.argv, { check: false, timeout: timeoutS + 5, input: asked.stdin });
  return answer(spec, rc, out);
}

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

// T3's defaults for new chats as [host_agent] sets them (settings.json keys).
export function t3Defaults(cfg: Cluster): Json {
  const ha = cfg.host_agent;
  const out: Json = {};
  if (ha.model) out['defaultModelSelection'] = { instanceId: instanceOf(ha.model), model: ha.model };
  out['defaultRuntimeMode'] = ha.runtime_mode;
  out['defaultThreadEnvMode'] = ha.thread_mode;
  return out;
}

// T3's provider instance for a model id: Claude's models run in Claude Code, the rest in Codex.
export function instanceOf(model: string): string {
  return model.startsWith('claude') ? 'claudeAgent' : 'codex';
}

export interface Merged {
  settings: Json;
  set: string[];
  kept: string[]; // keys the person changed in T3 since agentctl last set them
}

// The defaults over T3's settings, except a key the person changed since agentctl last set it (`last`); full access
// is never kept, the host agent being root.
export function mergeT3(current: Json, desired: Json, last: Json): Merged {
  const settings: Json = { ...current };
  const set: string[] = [];
  const kept: string[] = [];
  for (const [key, want] of Object.entries(desired)) {
    const have = current[key];
    if (Bun.deepEquals(have, want)) continue;
    const theirs = have !== undefined && !(key in last && Bun.deepEquals(have, last[key]));
    if (theirs && !(key === 'defaultRuntimeMode' && have === 'full-access')) {
      kept.push(key);
      continue;
    }
    settings[key] = want;
    set.push(key);
  }
  return { settings, set, kept };
}

// What agentctl last set in the host agent's T3: its defaults and the projects it added.
export interface Applied {
  t3: Json;
  projects: string[];
}

export function appliedPath(cfg: Cluster): string {
  return `${folder(cfg)}/${APPLIED}`;
}

export function readApplied(cfg: Cluster): Applied {
  const got = loadObject(appliedPath(cfg));
  const t3 = isObject(got['t3']) ? got['t3'] : {};
  const projects = Array.isArray(got['projects']) ? got['projects'].filter((p) => typeof p === 'string') : [];
  return { t3, projects };
}

export type LiveProject = Project;

// The host folders a container can write: every rendered mount that isn't read-only, and every running or stopped
// container's (Coolify's and other stacks' too).
export function containerWritable(cfg: Cluster): string[] {
  return [...new Set([...render.writableMounts(cfg), ...host.dockerMounts()])].sort();
}

// The writable mount `path` is in ('' when none): a path the host agent must never load anything from.
export function insideWritable(path: string, writable: string[]): string {
  for (const p of new Set([path, realpath(path)])) {
    const hit = writable.find((m) => p === m || p.startsWith(m.endsWith('/') ? m : `${m}/`));
    if (hit) return hit;
  }
  return '';
}

// [host_agent] projects and context a container could write, with the mount that makes them so.
export function unsafePaths(cfg: Cluster, writable: string[]): [string, string][] {
  const ha = cfg.host_agent;
  const paths = [...ha.projects.map((p) => p.path), ...(ha.context ? [ha.context] : [])];
  return paths.map((p): [string, string] => [p, insideWritable(p, writable)]).filter(([, m]) => m);
}

function ownedByRoot(path: string): boolean {
  try {
    return statSync(path).uid === 0;
  } catch {
    return true;
  }
}

function modeOf(path: string): number | undefined {
  try {
    return statSync(path).mode & 0o7777;
  } catch {
    return undefined;
  }
}

// A unified diff of the file now against `text`, shown under a dry run's "would write".
export function diff(path: string, text: string): string {
  const now = isFile(path) ? path : '/dev/null';
  const [, out] = run(['diff', '-u', '--label', `${path} (now)`, '--label', `${path} (after)`, now, '-'], {
    check: false,
    input: text,
  });
  return out;
}

// Writes `text` when it differs (an existing file keeps its mode); a dry run shows the diff.
async function write(plan: Plan, what: string, path: string, text: string, mode = 0o600): Promise<boolean> {
  if (!differs(path, text)) return false;
  await plan.do(what, null, () => {
    writeAtomic(path, text, modeOf(path) ?? mode);
  });
  if (plan.dry) for (const line of diff(path, text).split('\n')) say(`      ${line}`);
  return true;
}

async function chmod(plan: Plan, path: string, mode: number): Promise<void> {
  const now = modeOf(path);
  if (now === undefined || now === mode) return;
  const octal = (n: number): string => n.toString(8).padStart(4, '0');
  await plan.do(`set ${path} to mode ${octal(mode)} (now ${octal(now)})`, null, () => {
    chmodSync(path, mode);
  });
}

// The tools that start helpers of their own; the agent image blocks them in managed-settings.json and its Codex requirements.
export const SUBAGENT_TOOLS = ['Agent', 'Task', 'TeamCreate'];
const SUBAGENT_MATCHER = `^(${SUBAGENT_TOOLS.join('|')})$`;

// Its Claude Code settings with the image's block on built-in subagents (the image sets it in managed-settings.json):
// deny rules take the tools away, the hook sends a model that still reaches them to T3. undefined when it is all there
// already or the file isn't JSON (left as it is).
export function claudeSettings(current: string | undefined, hook: string): string | undefined {
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(current ?? '{}') as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const permissions = (doc['permissions'] ?? {}) as Record<string, unknown>;
  const deny = Array.isArray(permissions['deny']) ? (permissions['deny'] as unknown[]) : [];
  const missingDeny = SUBAGENT_TOOLS.filter((tool) => !deny.includes(tool));
  const hooks = (doc['hooks'] ?? {}) as Record<string, unknown>;
  const pre = Array.isArray(hooks['PreToolUse']) ? (hooks['PreToolUse'] as unknown[]) : [];
  const hooked =
    JSON.stringify(pre).includes(JSON.stringify(SUBAGENT_MATCHER)) &&
    JSON.stringify(pre).includes(JSON.stringify(hook));
  if (!missingDeny.length && hooked) return undefined;
  const entry = { matcher: SUBAGENT_MATCHER, hooks: [{ type: 'command', command: hook, timeout: 5 }] };
  doc['permissions'] = { ...permissions, deny: [...deny, ...missingDeny] };
  doc['hooks'] = { ...hooks, PreToolUse: hooked ? pre : [...pre, entry] };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

const CODEX_REQUIREMENTS_MARK = "# Codex's managed requirements";

// The image's Codex requirements (subagent tools off, hook to T3) with the hook at the host agent's link; undefined when
// the file there is somebody else's.
export function codexRequirements(current: string | undefined, hook: string): string | undefined {
  if (current !== undefined && !current.startsWith(CODEX_REQUIREMENTS_MARK)) return undefined;
  const image = readFileSync(join(REPO, 'image', 'codex-requirements.toml'), 'utf8');
  return image.replace('/usr/local/bin/use-t3-threads', hook);
}

// ~/.claude/CLAUDE.md imports the context file; Codex's AGENTS.md (no imports) says to read it.
export function claudeMd(current: string | undefined, context: string): string {
  const line = `@${context}`;
  if (current === undefined) return `${line}\n`;
  if (current.split('\n').some((l) => l.trim() === line)) return current;
  return `${line}\n\n${current}`;
}

export function agentsMd(current: string | undefined, context: string): string {
  const line = `At the start of every session read ${context}.`;
  if (current === undefined) return `# Host agent\n\n${line}\n`;
  if (current.includes(context)) return current;
  return `${current.replace(/\n*$/, '\n')}\n${line}\n`;
}

async function contextFiles(cfg: Cluster, plan: Plan): Promise<void> {
  const { home, context } = cfg.host_agent;
  if (!context) return;
  if (!isFile(context)) warn(`the host agent's context ${context} does not exist yet; its chats start without it`);
  const claude = `${home}/${CLAUDE_MD}`;
  await write(plan, `make the host agent's Claude Code read ${context}`, claude, claudeMd(readText(claude), context));
  const codex = `${home}/${AGENTS_MD}`;
  await write(plan, `make the host agent's Codex read ${context}`, codex, agentsMd(readText(codex), context));
}

async function t3Settings(cfg: Cluster, plan: Plan, last: Applied): Promise<void> {
  const path = `${cfg.host_agent.home}/${T3_SETTINGS}`;
  const merged = mergeT3(loadObject(path), t3Defaults(cfg), last.t3);
  for (const key of merged.kept) say(`  the host agent's T3 keeps its own ${key} (changed in T3)`);
  if (!merged.set.length) return;
  const text = `${JSON.stringify(merged.settings, null, 2)}\n`;
  await write(plan, `set the host agent's T3 ${merged.set.join(', ')}`, path, text);
}

// Adds the configured projects T3 doesn't have; one agentctl added before and the person removed stays removed.
async function projects(cfg: Cluster, plan: Plan, last: Applied): Promise<string[]> {
  const ha = cfg.host_agent;
  const live = host.projects(cfg);
  const added: string[] = [];
  for (const p of ha.projects) {
    if (live.some((l) => l.path === p.path && !l.deleted)) {
      added.push(p.path);
      continue;
    }
    if (last.projects.includes(p.path)) {
      say(`  the host agent's T3 keeps ${p.name} removed (${p.path} was removed in T3)`);
      added.push(p.path);
      continue;
    }
    if (!isDir(p.path)) {
      warn(`the host agent's project ${p.name}: ${p.path} is not a folder, so T3 doesn't get it yet`);
      continue;
    }
    await plan.do(`add the project ${p.name} (${p.path}) to the host agent's T3`, null, () => host.addProject(cfg, p));
    added.push(p.path);
  }
  return added;
}

// git refuses a repository root doesn't own (a Windows drive's, another user's) until it is a safe.directory.
async function safeDirectories(cfg: Cluster, plan: Plan): Promise<void> {
  const gitconfig = `${cfg.host_agent.home}/${GITCONFIG}`;
  const [, out] = run(['git', 'config', '--file', gitconfig, '--get-all', 'safe.directory'], { check: false });
  const trusted = new Set(out.split('\n').map((l) => l.trim()));
  for (const p of cfg.host_agent.projects) {
    if (!exists(`${p.path}/.git`) || ownedByRoot(p.path) || trusted.has(p.path) || trusted.has('*')) continue;
    await plan.do(`let the host agent's git work in ${p.path} (safe.directory)`, [
      'git',
      'config',
      '--file',
      gitconfig,
      '--add',
      'safe.directory',
      p.path,
    ]);
  }
  await chmod(plan, gitconfig, 0o600);
}

// The pinned codebase-memory-mcp installed and linked for its code index; the version it replaces stays for the chats
// still running its server, older ones go, as does the code index before it (repowise). One that is missing, does not
// run or reports another version is installed again. A failed install is a warning and leaves the link as it was (none
// at first); the update's code index line fails.
async function codeIndexTool(cfg: Cluster, plan: Plan): Promise<void> {
  const version = codeIndexVersion(builds(cfg));
  const dir = codeIndexDir(cfg, version);
  const bin = `${dir}/codebase-memory-mcp`;
  const link = codeIndexLink(cfg);
  if (!names(host.codeIndexVersion(bin), version)) {
    const again = exists(bin) ? ' again (it did not run as that version)' : '';
    const why = await plan.do(
      `install codebase-memory-mcp ${version} for the host agent's code index${again}`,
      null,
      () => host.installCodeIndex(cfg, dir),
    );
    if (why) {
      warn(`the host agent's code index waits: codebase-memory-mcp ${version} did not install (${why})`);
      return;
    }
    if (!plan.dry && !names(host.codeIndexVersion(bin), version)) {
      warn(
        `the host agent's code index waits: codebase-memory-mcp ${version} installed but does not run as that version`,
      );
      return;
    }
  }
  const was = lexists(link) ? readlinkSync(link) : '';
  if (was !== bin)
    await plan.do(`link codebase-memory-mcp ${version} for the host agent`, null, () => {
      replaceLink(bin, link);
      const versions = dirname(dir);
      const kept = new Set([dir, dirname(was)]);
      for (const v of readdirSync(versions)) {
        if (!kept.has(join(versions, v))) rmSync(join(versions, v), { recursive: true, force: true });
      }
    });
  const refused = plan.dry ? '' : host.codeIndexCacheRefused(link, environment(cfg));
  if (refused) warn(`the host agent's code index waits: ${refused}`);
  const old = oldCodeIndex(cfg).filter((p) => lexists(p));
  if (old.length)
    await plan.do('remove repowise, the code index before', null, () => {
      for (const p of old) rmSync(p, { recursive: true, force: true });
    });
}

const SLOW_S = 1;

// Runs `fn`, and says what it was when it took SLOW_S or more: a host agent that needs nothing should take no time.
async function lapped<T>(what: string, fn: () => T | Promise<T>): Promise<T> {
  const began = clock.monotonic();
  try {
    return await fn();
  } finally {
    const took = clock.monotonic() - began;
    if (took >= SLOW_S) say(`  host agent: ${what} took ${took.toFixed(1)}s`);
  }
}

// Only Accounts runs release code: restarting it alone keeps T3, and the chat running this, up.
async function restartAccounts(cfg: Cluster, plan: Plan): Promise<void> {
  await plan.do('restart the host agent’s Accounts on the new release', [
    'supervisorctl',
    '-c',
    supervisorConf(cfg),
    'restart',
    'accounts',
  ]);
}

export const SETTLED = 'host-agent';

// What the host agent is, hashed: this file (what apply does to it), [host_agent] and what it renders from it, what is
// installed in its folders and the code index it links. The same again as a clean apply left it, running in the pool,
// means apply would change nothing.
export function settledKey(cfg: Cluster): string {
  const ha = cfg.host_agent;
  const home = ha.home;
  const hook = `${folder(cfg)}/bin/use-t3-threads`;
  const files = [
    supervisorConf(cfg),
    host.unitPath,
    dockerShimPath(cfg),
    `${home}/.claude/settings.json`,
    host.codexRequirements,
    `${home}/${CLAUDE_MD}`,
    `${home}/${AGENTS_MD}`,
    `${home}/${T3_SETTINGS}`,
    appliedPath(cfg),
    `${home}/${GITCONFIG}`,
  ];
  const link = codeIndexLink(cfg);
  return verified.keyOf(
    SETTLED,
    createHash('sha256')
      .update(readFileSync(import.meta.path))
      .digest('hex'),
    ha,
    cfg.auth.admins[0],
    supervisord(cfg),
    unit(cfg),
    dockerShim(),
    t3Defaults(cfg),
    codeIndexVersion(builds(cfg)),
    codexRequirements(undefined, hook),
    files.map((p) => [readText(p), modeOf(p)]),
    [folder(cfg), home, ha.workspace, `${folder(cfg)}/bin`, `${folder(cfg)}/run`, queueDir(cfg)].map(isDir),
    [modeOf(home), modeOf(host.codeIndexCache), exists(host.dropInPath)],
    missingTools(home),
    WRAPPERS.map((name) => realpath(`${folder(cfg)}/bin/${name}`)),
    lexists(link) ? readlinkSync(link) : '',
    oldCodeIndex(cfg).map(lexists),
  );
}

// `ensure` for apply: left out while the host agent is what a clean apply left, running in the pool; then only an
// Accounts that started before this release is restarted. Not looked at again: the T3 projects, the code index's
// version and cache, the folders containers can write (the doctor's host-agent checks do, as does the next full apply,
// for a day at most).
export async function settle(cfg: Cluster, plan: Plan, movingIntoPool: boolean): Promise<void> {
  const key = cfg.host_agent.enabled && !plan.dry && !movingIntoPool ? settledKey(cfg) : '';
  if (key && verified.fresh(cfg, SETTLED, key) && host.active() && host.cgroup().startsWith(`/${POOL_SLICE}/`)) {
    if (host.accountsStale(cfg)) await restartAccounts(cfg, plan);
    return;
  }
  const warned = OUT.warned;
  await ensure(cfg, plan, true, movingIntoPool);
  if (key && OUT.warned === warned && host.active()) verified.record(cfg, SETTLED, settledKey(cfg));
}

// Make the host match [host_agent]: on, its folders, tools, settings and running unit; off, no unit. start=false
// writes everything but never touches systemd (a setup into a throwaway root). movingIntoPool: the job moving its folder
// into the pool (poolfolders.ts) stops and starts it after this agentctl, so this restarts nothing.
export async function ensure(cfg: Cluster, plan: Plan, start = true, movingIntoPool = false): Promise<void> {
  const ha = cfg.host_agent;
  if (!ha.enabled) {
    if (exists(host.unitPath))
      await plan.do(`turn the host agent off (its files stay in ${folder(cfg)})`, null, () => {
        remove(start);
      });
    return;
  }
  const unsafe = await lapped('looking at the containers’ mounts', () =>
    ha.projects.length || ha.context ? unsafePaths(cfg, containerWritable(cfg)) : [],
  );
  for (const [p, mount] of unsafe) {
    warn(`the host agent leaves out ${p}: a container can write it (through ${mount}), and it runs as root`);
  }
  const safe: Cluster = {
    ...cfg,
    host_agent: {
      ...ha,
      projects: ha.projects.filter((p) => !unsafe.some(([u]) => u === p.path)),
      context: unsafe.some(([u]) => u === ha.context) ? '' : ha.context,
    },
  };
  const folders = [folder(cfg), ha.home, ha.workspace, `${folder(cfg)}/bin`, `${folder(cfg)}/run`, queueDir(cfg)];
  for (const f of [...folders, host.codeIndexCache]) {
    if (!isDir(f)) await plan.do(`create ${f}`, null, () => mkdirSync(f, { recursive: true, mode: 0o700 }));
  }
  await chmod(plan, ha.home, 0o700);
  await chmod(plan, host.codeIndexCache, 0o700);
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
  await lapped('the code index', () => codeIndexTool(cfg, plan));
  const settings = `${ha.home}/.claude/settings.json`;
  if (!exists(settings)) {
    const text = `${JSON.stringify(CLAUDE_SETTINGS, null, 2)}\n`;
    await write(plan, "set the host agent's Claude Code to auto mode", settings, text);
  }
  const hook = `${folder(cfg)}/bin/use-t3-threads`;
  const hooked = claudeSettings(readText(settings), hook);
  if (hooked !== undefined)
    await write(plan, "send the host agent's Claude Code helpers to T3 child threads", settings, hooked);
  const requirements = codexRequirements(readText(host.codexRequirements), hook);
  if (requirements !== undefined && differs(host.codexRequirements, requirements)) {
    await plan.do('make the folder for the Codex requirements', null, () => {
      mkdirSync(dirname(host.codexRequirements), { recursive: true });
    });
    await write(
      plan,
      "send the host agent's Codex helpers to T3 child threads",
      host.codexRequirements,
      requirements,
      0o644,
    );
  }
  await contextFiles(safe, plan);
  const last = readApplied(cfg);
  await t3Settings(safe, plan, last);
  const added = await lapped('T3’s projects', () => projects(safe, plan, last));
  await lapped('git’s safe folders', () => safeDirectories(safe, plan));
  const applied: Applied = { t3: t3Defaults(cfg), projects: added };
  if (!Bun.deepEquals(readApplied(cfg), applied) || !isFile(appliedPath(cfg))) {
    await write(
      plan,
      'note what agentctl set in the host agent',
      appliedPath(cfg),
      `${JSON.stringify(applied, null, 2)}\n`,
    );
  }
  const confChanged = await write(plan, `write ${supervisorConf(cfg)}`, supervisorConf(cfg), supervisord(cfg));
  const shim = dockerShimPath(cfg);
  await write(plan, `write ${shim} (containers the host agent starts join ${POOL_SLICE})`, shim, dockerShim(), 0o755);
  await chmod(plan, shim, 0o755);
  const active = start && host.active();
  // a running unit changes slice only on a stop and a start, never on a restart
  const moving = active && !host.cgroup().startsWith(`/${POOL_SLICE}/`);
  const text = unit(cfg);
  const unitChanged = differs(host.unitPath, text);
  if (unitChanged) {
    await plan.do(`write ${host.unitPath}`, null, () => {
      writeUnit(text, start);
    });
    if (plan.dry) for (const line of diff(host.unitPath, text).split('\n')) say(`      ${line}`);
  }
  if (exists(host.dropInPath)) {
    await plan.do(`remove ${host.dropInPath} (the unit sets the slice itself now)`, null, () => {
      unlinkSync(host.dropInPath);
      if (start) run(['systemctl', 'daemon-reload']);
    });
  }
  if (movingIntoPool) return;
  if (start && active && !(confChanged || unitChanged || moving) && host.accountsStale(cfg)) {
    await restartAccounts(cfg, plan);
    return;
  }
  if (!start || !(confChanged || unitChanged || moving || !active)) return;
  const what = moving
    ? `move the host agent (T3 on ${ha.address}:${ha.port}) into ${POOL_SLICE}: stop it, then start it`
    : `${active ? 'restart' : 'start'} the host agent (T3 on ${ha.address}:${ha.port})`;
  if (host.insideUnit()) {
    // run from the host agent's own terminal: restarting it now would kill this agentctl before it is done
    await plan.do(`${what} once this agentctl exits`, restartAfterExit(process.pid, moving));
    return;
  }
  await plan.do(what, moving ? ['sh', '-c', bounce(moving)] : ['systemctl', 'restart', UNIT]);
}

// Restarts the host agent; moving to another slice takes a stop and a start.
export function bounce(moving: boolean): string {
  return moving ? `systemctl stop ${UNIT}; exec systemctl start ${UNIT}` : `exec systemctl restart ${UNIT}`;
}

// A transient unit, outside the host agent's cgroup, that restarts the host agent once process pid is gone.
export function restartAfterExit(pid: number, moving = false): string[] {
  return [
    'systemd-run',
    '--collect',
    '--quiet',
    `--unit=agentlab-host-agent-restart-${pid}`,
    '--description=agentlab: restart the host agent after agentctl',
    '-p',
    'Slice=agentlab.slice',
    '-p',
    'MemoryMax=64M',
    '-p',
    'MemorySwapMax=0',
    'sh',
    '-c',
    `while kill -0 ${pid} 2>/dev/null; do sleep 1; done; ${bounce(moving)}`,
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

function writeUnit(text: string, start: boolean): void {
  writeAtomic(host.unitPath, text);
  if (!start) return;
  run(['systemctl', 'daemon-reload']);
  run(['systemctl', 'enable', '-q', UNIT]);
}

function remove(start: boolean): void {
  if (start) run(['systemctl', 'disable', '-q', '--now', UNIT], { check: false });
  unlinkSync(host.unitPath);
  if (start) run(['systemctl', 'daemon-reload']);
}

export interface SetupOptions {
  dry: boolean;
  root: string; // '' for the real host; else a folder everything is written under, with systemd left alone
}

// `agentctl host-agent setup`: the host agent's part of apply alone. --root writes a fresh setup under a throwaway
// folder (its home, folders and unit) to inspect, and starts nothing.
export async function setup(cfg: Cluster, opts: SetupOptions): Promise<{ root: string; changes: number }> {
  if (!cfg.host_agent.enabled) throw new Failed('the host agent is off: set [host_agent] enabled = true first');
  if (!opts.dry && !opts.root) needRoot('agentctl host-agent setup');
  let target = cfg;
  const root = opts.root ? resolvePath(opts.root) : '';
  if (root) {
    const ha = cfg.host_agent;
    target = { ...cfg, host_agent: { ...ha, home: `${root}${ha.home}`, workspace: `${root}${ha.workspace}` } };
    host.unitPath = `${root}${UNIT_PATH}`;
    host.dropInPath = `${root}${DROP_IN_PATH}`;
    host.codexRequirements = `${root}${CODEX_REQUIREMENTS}`;
  }
  const before = OUT.changes.length;
  say(`${opts.dry ? 'Dry run: ' : ''}the host agent${root ? ` under ${root} (systemd left alone)` : ''}`);
  try {
    await ensure(target, new Plan(opts.dry), !root);
  } finally {
    host.unitPath = UNIT_PATH;
    host.dropInPath = DROP_IN_PATH;
  }
  const changes = OUT.changes.length - before;
  if (!changes) say('  nothing to change');
  return { root, changes };
}

// The vendors' installers into its HOME; a failure is a warning, the rest of apply goes on.
function installTools(cfg: Cluster): void {
  const home = cfg.host_agent.home;
  const env = { ...process.env, HOME: home, PATH: path(cfg), BUN_INSTALL: `${home}/.bun` };
  const [rc, out] = run(['bash', TOOLS_SCRIPT], { check: false, env, cwd: home });
  for (const line of out.split('\n')) if (line.startsWith('changed') || line.startsWith('FAILED')) say(`  ${line}`);
  if (rc) warn(`the host agent's tools are not all installed (exit ${rc}): see ${home}/logs, then apply again`);
}

// A one-time T3 pairing link from the host's shell, made by its Accounts app as the hub's Pair button makes one.
export function pair(cfg: Cluster, label: string): Promise<{ url: string; expires: string }> {
  needRoot('agentctl host-agent pair');
  if (!cfg.host_agent.enabled) {
    throw new Failed('the host agent is off: set [host_agent] enabled = true, then agentctl apply');
  }
  let made: Output<typeof accounts.pair>;
  try {
    made = askAccounts(cfg, accounts.pair, { kind: 'app', label: label || 'host agent', host: cfg.domain });
  } catch (error) {
    throw new Failed(`T3 could not make a pairing link: ${error instanceof Error ? error.message : ''}`);
  }
  if (!made.available) throw new Failed(`T3 could not make a pairing link: ${made.reason}`);
  say(`Open this on the device to pair (one use, until ${made.expires}): ${made.url}`);
  return Promise.resolve({ url: made.url, expires: made.expires });
}

export function collect(cfg: Cluster): HostAgentStatus {
  const ha = cfg.host_agent;
  const on = ha.enabled;
  const missing = on ? missingTools(ha.home) : [];
  return {
    enabled: on,
    active: on && host.active(),
    url: on ? shortUrl(cfg) : '',
    full_url: on ? url(cfg) : '',
    tools: on ? Object.fromEntries(Object.keys(TOOLS).map((name) => [name, !missing.includes(name)])) : {},
    signed_in: on ? signedIn(ha.home) : {},
  };
}

// Codex turned off in its T3 (Settings → Providers): its sign-in isn't missed.
export function codexOff(home: string): boolean {
  const instances = loadObject(`${home}/${T3_SETTINGS}`)['providerInstances'];
  const codex = isObject(instances) ? instances['codex'] : undefined;
  return isObject(codex) && codex['enabled'] === false;
}

export function checks(cfg: Cluster, c: Checks): void {
  const ha = cfg.host_agent;
  if (!ha.enabled) {
    if (exists(host.unitPath))
      c.add('host-agent', false, `${UNIT} is installed but [host_agent] is off`, 'agentctl apply', 'warning');
    return;
  }
  const active = host.active();
  c.add(
    'host-agent',
    active,
    active ? `host agent: running, T3 on ${ha.address}:${ha.port}` : `host agent: not running (${UNIT})`,
    `agentctl host-agent setup; then journalctl -u ${UNIT}`,
  );
  if (active) {
    const cgroup = host.cgroup();
    const pooled = cgroup.startsWith(`/${POOL_SLICE}/`);
    c.add(
      'host-agent-pool',
      pooled,
      pooled
        ? `host agent: in the agents' memory pool (${POOL_SLICE})`
        : `host agent: outside ${POOL_SLICE} (${cgroup})`,
      'agentctl host-agent setup (it stops and starts the host agent)',
      'warning',
    );
  }
  if (ha.projects.length || ha.context) {
    const unsafe = unsafePaths(cfg, containerWritable(cfg));
    c.add(
      'host-agent-paths',
      !unsafe.length,
      unsafe.length
        ? `host agent: left out, a container can write ${unsafe.map(([p, m]) => `${p} (via ${m})`).join(', ')}`
        : 'host agent: no container can write its projects or context',
      'move them out of folders containers mount, or drop them from [host_agent]',
    );
  }
  if (!isRoot()) {
    c.sudo('host-agent-home', "the host agent's tools, sign-ins and T3 settings (its home is root's)");
    return;
  }
  const missing = missingTools(ha.home);
  c.add(
    'host-agent-tools',
    !missing.length,
    missing.length ? `host agent: ${missing.join(', ')} not installed` : 'host agent: tools installed',
    `agentctl host-agent setup (installer logs in ${ha.home}/logs)`,
  );
  // its code index (host-agent-code-index) is codeindex.ts's, with every other place a coding agent runs
  const out = Object.entries(signedIn(ha.home))
    .filter(([name, ok]) => !ok && !(name === 'codex' && codexOff(ha.home)))
    .map(([name]) => name);
  c.add(
    'host-agent-sign-ins',
    !out.length,
    out.length ? `host agent: not signed in to ${out.join(', ')}` : 'host agent: signed in',
    'an admin signs it in on the hub: Agents → host → Sign-ins',
    'warning',
  );
  const settings = loadObject(`${ha.home}/${T3_SETTINGS}`);
  c.add(
    'host-agent-bypass',
    settings['defaultRuntimeMode'] !== 'full-access',
    settings['defaultRuntimeMode'] === 'full-access'
      ? "host agent: T3's new chats run with full access, as root"
      : 'host agent: T3 never defaults to full access',
    'agentctl host-agent setup',
  );
  const due = mergeT3(settings, t3Defaults(cfg), readApplied(cfg).t3).set;
  const live = host.projects(cfg);
  const gone = readApplied(cfg).projects;
  const absent = ha.projects
    .filter((p) => !gone.includes(p.path) && !live.some((l) => l.path === p.path && !l.deleted))
    .map((p) => p.name);
  c.add(
    'host-agent-setup',
    !due.length && !absent.length,
    due.length || absent.length
      ? `host agent: T3 lacks ${[...due, ...absent.map((n) => `project ${n}`)].join(', ')} from [host_agent]`
      : 'host agent: T3 matches [host_agent]',
    'agentctl host-agent setup --dry-run, then without it',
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
