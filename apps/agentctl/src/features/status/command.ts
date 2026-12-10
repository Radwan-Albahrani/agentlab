// `agentctl status`: agents, health, memory and disk at a glance, plus the host's jobs and dependencies.
import { hubUrls } from '@agentlab/platform/cluster';
import type { JobView } from '@agentlab/core';
import { type Budget, gb, type Level, overCap } from '@agentlab/core/storage';
import { withAgentFolder } from '@/features/agents/index.ts';
import * as config from '@/core/config.ts';
import type { AgentCfg, Cluster } from '@/core/config.ts';
import { convert, disks } from '@/features/storage/index.ts';
import { deploy, queues, DOCKET_STACK } from '@/features/stacks/index.ts';
import { deps } from '@/features/deps/index.ts';
import { hostagent } from '@/features/host-agent/index.ts';
import * as privileges from '@/features/privileges/command.ts';
import { template } from '@/features/companions/index.ts';
import { update, type UpdateRecord } from '@/features/updates/index.ts';
import { isObject, isRoot, loadObject, Needs, run, say, type Json } from '@/core/util.ts';

export interface ContainerState {
  state: string; // Docker's State.Status (running, exited, ...), or 'absent'
  health: string; // Docker's State.Health.Status, or ''
  container: string;
}

export interface OwnStatus {
  status?: string; // the companion's own status.json state
  error?: string;
}

export interface AgentStatus extends ContainerState {
  id: string;
  owner: string;
  memory_limit: string;
  disk_used_gib: number | null;
  disk_size_gib: number | null;
  disk_fs: string; // as mounted ('' for the host's own disk), with when it became btrfs
  stored_gib: number | null; // its folder on disk at the watcher's last scan, as the hub's Storage screen shows
  memory?: string; // filled in once docker stats has run
}

export interface CompanionStatus extends ContainerState, OwnStatus {
  name: string;
  agent: string;
}

// The Python Docket's files in an agent's home: nobody used that Docket, so they are a person's to delete.
export interface OldDocket {
  agent: string;
  paths: string[];
}

export interface Status {
  core: Record<string, string>; // service -> 'running healthy', 'absent', ...
  agents: AgentStatus[];
  companions: CompanionStatus[];
  conversions?: Record<string, string>; // disk -> its btrfs conversion line, while one is under way
  budget?: Budget | null; // the disk budget as the watcher last measured it
  update?: UpdateRecord;
  companion_templates?: Json; // template's state file: companion name -> its template record
  host_agent?: hostagent.HostAgentStatus;
  dependencies?: deps.Dependencies & { line: string };
  jobs?: JobView[] | null; // the host queue's failed, running and retrying jobs; null when it can't be reached
  old_docket?: OldDocket[];
}

// Where the Python Docket kept its things, relative to the agent's home.
export const OLD_DOCKET: [folder: string, name: string][] = [
  ['.local/state/agent', 'docket'],
  ['.config/agent', 'docket.json'],
  ['.config/agent', 'docket-personas.json'],
  ['.config/agent', 'linear-key'],
];

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function inspect(id: string): Json {
  const [rc, out] = run(['docker', 'inspect', id], { check: false });
  if (rc) return {};
  try {
    const got: unknown = JSON.parse(out);
    const first: unknown = Array.isArray(got) ? got[0] : undefined;
    return isObject(first) && isObject(first['State']) ? first['State'] : {};
  } catch {
    return {};
  }
}

function stateOf(cfg: Cluster, stack: string, service: string): ContainerState {
  const ids = deploy.containers(cfg, stack, service, true);
  const first = ids[0];
  if (!first) return { state: 'absent', health: '', container: '' };
  const info = inspect(first);
  const health = isObject(info['Health']) ? info['Health']['Status'] : '';
  return {
    state: typeof info['Status'] === 'string' ? info['Status'] : '',
    health: typeof health === 'string' ? health : '',
    container: first,
  };
}

function memory(ids: string[]): Map<string, string> {
  if (!ids.length) return new Map();
  const out = run(['docker', 'stats', '--no-stream', '--format', '{{.ID}}\t{{.MemUsage}}', ...ids], {
    check: false,
  })[1];
  const rows = new Map<string, string>();
  for (const line of out.split('\n')) {
    const [id, use] = line.split('\t');
    if (id !== undefined && use !== undefined) rows.set(id, use);
  }
  return rows;
}

// The state of a service of a stack in one line: 'running healthy', 'exited', 'absent'.
function serviceLine(cfg: Cluster, stack: string, service: string): string {
  const ids = deploy.containers(cfg, stack, service, true);
  const first = ids[0];
  if (!first) return 'absent';
  return run([
    'docker',
    'inspect',
    '-f',
    '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}',
    first,
  ])[1].trim();
}

function day(seconds: number): string {
  const d = new Date(seconds * 1000);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// The agent's disk's filesystem as mounted: 'btrfs (converted 2026-12-01)' once its conversion finished.
export function fsOf(cfg: Cluster, a: AgentCfg): string {
  const fs = a.storage_unit ? disks.mountFs(a.storage_unit) : '';
  if (fs !== 'btrfs') return fs;
  const done = convert.progress(cfg, cfg.storage.mode === 'per-person' ? config.person(a.owner) : 'pool');
  return done?.state === 'done' && typeof done.at === 'number' ? `${fs} (converted ${day(done.at)})` : fs;
}

// What status shows of the companion's own status.json (an exited container that isn't configured yet is waiting,
// not broken); nothing when it is unreadable.
export function own(statusJson: Json | null): OwnStatus {
  if (statusJson === null) return {};
  const state = statusJson['state'];
  const error = statusJson['error'];
  return { status: typeof state === 'string' ? state : '', error: typeof error === 'string' ? error : '' };
}

// The Python Docket's leftovers in each agent's home (root reads them without following the agent's links).
export function oldDocket(cfg: Cluster): OldDocket[] {
  const out: OldDocket[] = [];
  for (const a of cfg.agents) {
    const home = `${a.path}/home`;
    const paths: string[] = [];
    for (const [folder, name] of OLD_DOCKET) {
      try {
        if (withAgentFolder(home, folder, false, (f) => f.exists(name))) paths.push(`${home}/${folder}/${name}`);
      } catch {
        // no such folder (or not readable as this user): nothing to report
      }
    }
    if (paths.length) out.push({ agent: a.id, paths });
  }
  return out;
}

export function collect(cfg: Cluster): Status {
  const core: Record<string, string> = {};
  for (const svc of ['edge', 'gate', 'hub']) core[svc] = serviceLine(cfg, 'agentlab-core', svc);
  core['docket'] = serviceLine(cfg, DOCKET_STACK, 'docket');
  const [stored] = disks.stored(cfg);
  const agents: AgentStatus[] = cfg.agents.map((a) => {
    const use = disks.usage(a.storage_unit || a.path);
    const mine = stored.get(a.id);
    return {
      id: a.id,
      owner: a.owner,
      ...stateOf(cfg, `agentlab-agent-${a.id}`, 'agent'),
      memory_limit: a.memory,
      disk_used_gib: use ? round1(use.used / 2 ** 30) : null,
      disk_size_gib: use ? round1(use.size / 2 ** 30) : null,
      disk_fs: fsOf(cfg, a),
      stored_gib: mine === undefined ? null : round1(mine / 2 ** 30),
    };
  });
  const mem = memory(agents.filter((x) => x.state === 'running').map((x) => x.container));
  for (const x of agents) x.memory = mem.get(x.container.slice(0, 12)) ?? '';
  const companions: CompanionStatus[] = cfg.companions.map((c) => ({
    name: c.name,
    agent: c.agent,
    ...stateOf(cfg, `agentlab-companion-${c.name}`, 'companion'),
    ...own(template.status(cfg, c)),
  }));
  return { core, agents, companions };
}

function jobLine(j: JobView): string {
  const tries = j.attempts > 1 ? ` (${j.attempt} of ${j.attempts})` : '';
  if (j.state === 'failed') return `failed: ${j.title}: ${j.failedReason ?? ''}`.trimEnd();
  if (j.state === 'retrying') return `retrying: ${j.title}${tries}${j.failedReason ? `: ${j.failedReason}` : ''}`;
  return `${j.state}: ${j.title}`;
}

export function budgetLine(b: Budget, now = Date.now() / 1000): string {
  const over = overCap(b).map((p) => p.label.toLowerCase());
  const said = (l: Level): string =>
    l === 'block' ? ', new builds and heavy jobs paused' : l === 'warn' ? ', nearly full' : '';
  const wsl = b.wsl ? `; WSL disk ${gb(b.wsl.free)} free of ${gb(b.wsl.size)}${said(b.wsl.level)}` : '';
  return (
    `${gb(b.used)} of ${gb(b.budget)} (${b.pct}%${said(b.pool)})${wsl}, ` +
    `measured ${Math.max(0, Math.round((now - b.at) / 60))} min ago` +
    (over.length ? `; past their share: ${over.join(', ')}` : '')
  );
}

// The cluster and where its hub is, on the short tailnet name with the full one beside it.
export function headline(cfg: Cluster): string {
  const hub = hubUrls(cfg);
  const agents = cfg.hub.publish ? '' : `  https://${cfg.domain}`; // published agents are on ports of their own
  return `${cfg.name}${agents}  hub ${hub.url}${hub.full === hub.url ? '' : `  (full name ${hub.full})`}`;
}

export async function show(cfg: Cluster): Promise<Status> {
  if (!isRoot() && !privileges.dockerOk()) {
    const e = new Needs(
      'status reads Docker, which this user cannot reach: run `sudo agentctl status` (or join the docker group)',
    );
    e.result = { needs: 'sudo', command: 'sudo agentctl status' };
    throw e;
  }
  const s = collect(cfg);
  say(headline(cfg));
  say(
    `  core: ${Object.entries(s.core)
      .map(([k, v]) => `${k} ${v}`)
      .join('  ')}`,
  );
  for (const a of s.agents) {
    const disk = a.disk_size_gib ? `${a.disk_used_gib}/${a.disk_size_gib} GiB` : 'missing';
    const mine = a.stored_gib === null ? '-' : `${a.stored_gib} GiB`;
    const state = `${a.state} ${a.health}`.trim();
    say(
      `  ${a.id.padEnd(14)} ${state.padEnd(18)} mem ${(a.memory || '-').padEnd(22)} disk ${disk.padEnd(16)} ` +
        `${a.disk_fs.padEnd(6)} stores ${mine.padEnd(10)} ${a.owner}`,
    );
  }
  s.conversions = Object.fromEntries([...convert.lines(cfg)].map(([disk, [, text]]) => [disk, text]));
  for (const [disk, text] of Object.entries(s.conversions)) say(`  ${disk} disk: ${text}`);
  s.budget = disks.budget(cfg);
  say(`  disk budget: ${s.budget ? budgetLine(s.budget) : 'not measured yet'}`);
  for (const c of s.companions) {
    const mine = c.status ? `  ${c.status}` : '';
    say(`  companion ${c.name.padEnd(10)} ${c.state} ${c.health}${mine}  (agent ${c.agent})`);
  }
  if (cfg.host_agent.enabled) {
    const h = hostagent.collect(cfg);
    s.host_agent = h;
    const out = Object.entries(h.signed_in)
      .filter(([name, ok]) => !ok && !(name === 'codex' && hostagent.codexOff(cfg.host_agent.home)))
      .map(([name]) => name);
    const signed = out.length ? `not signed in to ${out.join(', ')}` : 'signed in';
    say(`  host agent     ${(h.active ? 'running' : 'stopped').padEnd(18)} ${h.url}  ${signed}  (root on this host)`);
  }
  const last = update.last(cfg);
  s.update = last;
  if (Object.keys(last).length) {
    const later = last.agents_deferred?.length ? `; waiting: ${last.agents_deferred.join(', ')}` : '';
    const err = last.error ? `: ${last.error}` : '';
    say(`  update ${last.at ?? '?'} ${last.result ?? '?'}${err} (${last.commit ?? ''})${later}`);
  }
  const d = deps.read(cfg);
  s.dependencies = { ...d, line: deps.line(d) };
  say(`  dependencies: ${s.dependencies.line}`);
  s.jobs = await queues.hostJobs();
  for (const j of s.jobs ?? []) say(`  job ${jobLine(j)}`);
  s.companion_templates = loadObject(template.statePath(cfg));
  for (const line of template.summary(cfg)) say(`  companion ${line}`);
  s.old_docket = oldDocket(cfg);
  for (const o of s.old_docket) {
    say(`  ${o.agent}: old Docket files, safe to delete: ${o.paths.join(' ')}`);
  }
  return s;
}
