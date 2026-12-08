// Disk usage, fill alerts, the disk budget and the per-folder breakdown for the hub's Storage screen (usage.json).
import { existsSync, readFileSync, readdirSync, statSync, statfsSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import type { ClusterJson } from '@agentlab/platform/cluster';
import { gigabytes } from '@agentlab/core/size-rules';
import type { Usage, Use } from '@agentlab/core/host';
import { BLOCK_AT, Budget, type Disk, gb, type Level, levelOf, refusal, STALE_S, worst } from '@agentlab/core/storage';
import { measure, placesOf } from '@agentlab/platform/storage/measure';
import { agentsOf, type Host } from '../../../host/utils/context.ts';
import { unitActive } from '../../../host/utils/run.ts';
import {
  ALERT_LEVELS,
  BUDGET_EVERY_S,
  CLUSTER_PATH,
  JANITOR_AT,
  MAIN,
  REARM_BELOW,
  SCAN_DEPTH,
  SCAN_EVERY_S,
  SCAN_MIN_BYTES,
} from '../../../host/utils/settings.ts';
import { now, type WatchFolder } from '../../../host/utils/watch-folder.ts';
import { isBtrfs, walk } from './stored.ts';

export const SCAN_UNIT = 'agentlab-watch-scan';
export const BUDGET_UNIT = 'agentlab-watch-budget';
export const MOUNTS = '/proc/self/mounts';
type Agent = ClusterJson['agents'][number];
type Convert = Usage['converts'][string];
type Row = NonNullable<Usage['scan']>['items'][number];

export interface StorageState {
  alerted?: Record<string, number>; // storage key -> level last alerted
  unmounted?: string[];
  wsl?: Level; // the WSL disk's level last seen
}

// The mount points in /proc/self/mounts, in order (the last mount at a path is the one in use).
function mountLines(mounts: string): string[][] {
  try {
    return readFileSync(mounts, 'utf8')
      .split('\n')
      .map((l) => l.split(/\s+/))
      .filter((f) => f.length > 1);
  } catch {
    return [];
  }
}

export function isMount(path: string, mounts = MOUNTS): boolean {
  const target = resolve(path);
  return mountLines(mounts).some((f) => f[1] === target);
}

function useOf(path: string): Use {
  const s = statfsSync(path);
  const size = s.blocks * s.bsize;
  return { size, used: size - s.bfree * s.bsize, avail: s.bavail * s.bsize };
}

// {size, used, avail} in bytes, or null when nothing is mounted there.
export function usage(path: string, mounts = MOUNTS): Use | null {
  return isMount(path, mounts) ? useOf(path) : null;
}

export function hostUsage(path: string): Use {
  return useOf(existsSync(path) ? path : '/');
}

export function crossed(pct: number): number {
  return Math.max(0, ...ALERT_LEVELS.filter((level) => pct >= level));
}

// ['up' | 'down', level] or undefined; `alerted` is the level last alerted (0 = none).
export function alertChange(pct: number, alerted: number): ['up' | 'down', number] | undefined {
  const level = crossed(pct);
  if (level > alerted) return ['up', level];
  if (alerted && pct < alerted - REARM_BELOW) return ['down', level];
  return undefined;
}

export async function alert(host: Host, state: StorageState, key: string, label: string, use: Use): Promise<void> {
  const pct = use.size ? (100 * use.used) / use.size : 0;
  state.alerted ??= {};
  const alerted = state.alerted;
  const change = alertChange(pct, alerted[key] ?? 0);
  if (change?.[0] === 'up') {
    host.events.record(
      'alert',
      `💾 ${label} ${pct.toFixed(0)}% full`,
      `${gigabytes(use.avail, 0, 'decimal')} GB left`,
      false,
    );
    if (change[1] >= JANITOR_AT) {
      await host.enqueue.janitor(`${label} at ${pct.toFixed(0)}%`);
      host.events.record('cleanup', `Cleanup started: ${label} at ${pct.toFixed(0)}%`);
    }
  } else if (change) {
    host.events.record('alert', `${label} back to ${pct.toFixed(0)}%`);
  }
  if (change) alerted[key] = change[1];
}

// The WSL disk rising to its warn or block level: the cleanup, with the Docker GC (agentlab's unused images, the build
// cache past its share), runs now, once per rise.
export async function wslCleanup(host: Host, state: StorageState, d: Disk): Promise<void> {
  const was = state.wsl ?? 'ok';
  state.wsl = d.level;
  if (d.level === 'ok' || d.level === was || worst(d.level, was) !== d.level) return;
  await host.enqueue.janitor(`WSL disk at ${Math.round(d.pct)}%`);
  host.events.record('cleanup', `Cleanup started: WSL disk at ${Math.round(d.pct)}% (${gb(d.free)} free)`);
}

// {fs: as mounted at `mount`, converted: when its btrfs conversion finished}, what is known of each.
export function kind(
  mount: string,
  disk: string,
  stateDir: string,
  mounts = MOUNTS,
): { fs?: string; converted?: number } {
  const out: { fs?: string; converted?: number } = {};
  for (const f of mountLines(mounts)) if (f[1] === mount && f[2]) out.fs = f[2];
  try {
    const done = JSON.parse(readFileSync(join(stateDir, `convert-${disk}.json`), 'utf8')) as {
      state?: unknown;
      at?: unknown;
    };
    if (done.state === 'done' && out.fs === 'btrfs') out.converted = Number(done.at ?? 0);
  } catch {
    // no conversion record
  }
  return out;
}

export function images(
  disks: string,
  agents: readonly Agent[],
  perPerson: boolean,
  poolImage: string,
): Usage['images'] {
  const names = new Set(perPerson ? agents.map((a) => basename(a.storage_unit)) : []);
  let files: string[];
  try {
    files = readdirSync(disks)
      .filter((n) => n.endsWith('.img'))
      .sort();
  } catch {
    return [];
  }
  const out: Usage['images'] = [];
  for (const file of files) {
    const path = join(disks, file);
    let st;
    try {
      st = statSync(path);
    } catch {
      continue;
    }
    const name = file.slice(0, -4);
    const used = perPerson ? names.has(name) : resolve(path) === resolve(poolImage || '/');
    out.push({ person: name, real: st.blocks * 512, size: st.size, changed: st.mtimeMs / 1000, used });
  }
  return out;
}

// Each disk's conversion under way, from agentctl's state files: 'pool' holds every agent, a person's disk theirs.
export async function converts(host: Host, agents: readonly Agent[]): Promise<Record<string, Convert>> {
  const out: Record<string, Convert> = {};
  let files: string[];
  try {
    files = readdirSync(host.paths.state)
      .filter((n) => n.startsWith('convert-') && n.endsWith('.json'))
      .sort();
  } catch {
    return out;
  }
  for (const file of files) {
    const name = file.slice('convert-'.length, -'.json'.length);
    let got: unknown;
    try {
      got = JSON.parse(readFileSync(join(host.paths.state, file), 'utf8'));
    } catch {
      continue;
    }
    if (typeof got !== 'object' || got === null || Array.isArray(got)) continue;
    const record = got as Record<string, unknown>;
    if (typeof record['state'] !== 'string' || record['state'] === 'done') continue;
    const on = agents.filter((a) => name === 'pool' || basename(a.storage_unit) === name);
    out[name] = {
      ...record,
      state: record['state'],
      agents: on.map((a) => a.id),
      owners: [...new Set(on.filter((a) => a.owner).map((a) => a.owner.toLowerCase()))].sort(),
      running: await unitActive(host.run, `agentlab-convert-${name}`),
    };
  }
  return out;
}

// Whether a cleanup finished after `at` (the janitor's closing event), so the breakdown is out of date.
export function cleanedSince(host: Host, at: number): boolean {
  for (const e of host.events.list(undefined, 200)) {
    if (e.at <= at) return false;
    if (e.kind === 'cleanup' && (e.title.startsWith('Cleanup freed') || e.title.startsWith('Cleanup: '))) return true;
  }
  return false;
}

export function startScan(host: Host): Promise<void> {
  return inUnit(host, SCAN_UNIT, 'scan');
}

export function startBudget(host: Host): Promise<void> {
  return inUnit(host, BUDGET_UNIT, 'budget');
}

// `main.ts <command>` in a transient unit of its own at idle priority, unless one runs already.
async function inUnit(host: Host, unit: string, command: string): Promise<void> {
  if (await unitActive(host.run, unit)) return;
  await host.run(['systemctl', 'reset-failed', unit]);
  await host.run([
    'systemd-run',
    '--unit',
    unit,
    '--collect',
    `--setenv=AGENTLAB_CLUSTER=${CLUSTER_PATH}`,
    ...[
      'Slice=agentlab.slice',
      'IOSchedulingClass=idle',
      'Nice=15',
      'MemoryHigh=512M',
      'MemoryMax=1G',
      'MemorySwapMax=0',
    ].flatMap((p) => ['-p', p]),
    process.execPath,
    MAIN,
    command,
  ]);
}

// The host agent's folder on the host, '' when it is off.
export function hostAgentFolder(host: Host): string {
  return host.cluster().host_agent?.folder ?? '';
}

// usage.json as it was last written: this feature owns the file, and everyone else reads it through these.
export function usageOf(store: WatchFolder): Partial<Usage> | undefined {
  return store.load('usage.json') as Partial<Usage> | undefined;
}

// The disk budget as last measured, however old; undefined before the first measure.
export function measuredBudget(store: WatchFolder): Budget | undefined {
  const got = Budget.safeParse(usageOf(store)?.budget);
  return got.success ? got.data : undefined;
}

// The storage page's last breakdown of the agents' folders: [agent, path below its folder, bytes].
export function scannedRows(store: WatchFolder): [string, string, number][] {
  const items = usageOf(store)?.scan?.items;
  const rows = Array.isArray(items) ? (items as { agent?: unknown; path?: unknown; bytes?: unknown }[]) : [];
  return rows.flatMap((r): [string, string, number][] =>
    typeof r.agent === 'string' && typeof r.path === 'string' && typeof r.bytes === 'number'
      ? [[r.agent, r.path, r.bytes]]
      : [],
  );
}

// The disk budget measured now into usage.json (in its own unit: du and docker take seconds).
export function measureBudget(host: Host): void {
  const budget = measure(placesOf(host.cluster()));
  host.store.dump('usage.json', { ...usageOf(host.store), budget });
}

// The disk budget as last measured, while it is fresh; undefined otherwise (a hot path never measures).
export function lastBudget(store: WatchFolder, at = now()): Budget | undefined {
  const got = measuredBudget(store);
  return got && at - got.at <= STALE_S ? got : undefined;
}

// Why `what` may not start now: the budget, as last measured, is at its block level; null when it may.
export function budgetRefusal(store: WatchFolder, what: string, at = now()): string | null {
  const b = lastBudget(store, at);
  return b ? refusal(b, what) : null;
}

// The part of the disk agents live on: the budget's agents' part on a shared pool, each person's own disk otherwise.
export interface Share {
  key: string; // 'pool', or the person's disk (its mount point)
  label: string;
  agents: string[];
  used: number; // bytes
  size: number;
}

type Placed = Pick<ClusterJson, 'agents' | 'storage'>;

export function sharesOf(usage: Partial<Usage> | undefined, cluster: Placed, at = now()): Share[] {
  const agents = cluster.agents.filter((a) => a.id && a.path);
  if (cluster.storage.mode !== 'per-person') {
    const b = usage?.budget;
    const pool = b && at - b.at <= STALE_S ? b.parts.find((p) => p.key === 'pool') : undefined;
    if (!pool?.cap || !agents.length) return [];
    return [
      { key: 'pool', label: "The agents' storage", agents: agents.map((a) => a.id), used: pool.bytes, size: pool.cap },
    ];
  }
  if (!usage?.units || at - (usage.at ?? 0) > STALE_S) return [];
  const out: Share[] = [];
  for (const [unit, use] of Object.entries(usage.units)) {
    const on = agents.filter((a) => a.storage_unit === unit).map((a) => a.id);
    if (use?.size && on.length) {
      out.push({ key: unit, label: `The ${basename(unit)} disk`, agents: on, used: use.used, size: use.size });
    }
  }
  return out;
}

// Why each agent's heavy jobs may not start now, by agent: the budget or its share at the block level.
export function heavyRefusals(store: WatchFolder, cluster: Placed, what: string, at = now()): Map<string, string> {
  const whole = budgetRefusal(store, what, at);
  if (whole) return new Map(cluster.agents.map((a) => [a.id, whole]));
  const out = new Map<string, string>();
  for (const s of sharesOf(usageOf(store), cluster, at)) {
    if (levelOf(s.used, s.size) !== 'block') continue;
    const why =
      `${what} refused: ${s.label.toLowerCase()} is ${Math.round((100 * s.used) / s.size)}% full (${gb(s.used)} of ` +
      `${gb(s.size)}, the limit for new work is ${BLOCK_AT}%). Free space (sudo agentctl storage clean) or raise ` +
      '[storage] budget.';
    for (const a of s.agents) out.set(a, why);
  }
  return out;
}

export async function check(host: Host, state: StorageState): Promise<void> {
  const units: Record<string, Use | null> = {};
  const agents = agentsOf(host);
  const st = host.cluster().storage;
  const perPerson = st.mode === 'per-person';
  for (const a of agents) {
    const unit = a.storage_unit;
    if (unit && !(unit in units)) {
      const use = usage(unit);
      units[unit] = use ? { ...use, ...kind(unit, perPerson ? basename(unit) : 'pool', host.paths.state) } : null;
    }
  }
  const disks: Record<string, Use | null> = {};
  for (const a of agents) disks[a.id] = a.storage_unit ? (units[a.storage_unit] ?? null) : hostUsage(a.path);
  const people: Record<string, Use | null> = {};
  if (perPerson) for (const a of agents) if (a.owner) people[a.owner.toLowerCase()] = disks[a.id] ?? null;
  const pool = perPerson || !Object.keys(units).length ? hostUsage(host.paths.data) : (Object.values(units)[0] ?? null);
  const converting = await converts(host, agents);
  // read last, right before it is written: the scan and budget units write their parts of it meanwhile
  const previous = usageOf(host.store);
  const snapshot = {
    ...previous,
    at: now(),
    disks,
    people,
    units,
    pool,
    converts: converting,
    images: images(host.paths.disks, agents, perPerson, st.pool_image),
  };
  host.store.dump('usage.json', snapshot);
  const unmounted = Object.entries(units)
    .filter(([, use]) => use === null)
    .map(([u]) => u)
    .sort();
  if (unmounted.length && JSON.stringify(state.unmounted) !== JSON.stringify(unmounted)) {
    host.events.record('alert', `Storage not mounted: ${unmounted.join(', ')}`, 'sudo agentctl apply', false);
  }
  state.unmounted = unmounted;
  for (const [unit, use] of Object.entries(units))
    if (use) await alert(host, state, unit, `${basename(unit)} disk`, use);
  const wsl = lastBudget(host.store)?.wsl;
  if (wsl)
    await wslCleanup(host, state, wsl); // its alerts are the budget's (alerts.ts)
  else await alert(host, state, '_server', 'Server disk', hostUsage(host.paths.data));
  const scan = snapshot.scan;
  const scanned = scan?.stored ? scan.at : 0; // an older scan measured file sizes
  if (now() - scanned > SCAN_EVERY_S || cleanedSince(host, scanned)) await startScan(host);
  const measured = snapshot.budget?.at ?? 0;
  if (now() - measured > BUDGET_EVERY_S || cleanedSince(host, measured)) await startBudget(host);
}

// Breakdown rows from `du -x -B1 --max-depth=N <base>` (space on disk); the agent's total has path ''.
export function breakdown(duOutput: string, agent: string, base: string): Row[] {
  const rows: Row[] = [];
  for (const line of duOutput.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const size = line.slice(0, tab);
    const folder = line.slice(tab + 1);
    if (!folder || !/^\d+$/.test(size)) continue;
    const rel = relative(base, folder) || '.';
    if (Number(size) >= SCAN_MIN_BYTES || rel === '.') {
      rows.push({ agent, path: rel === '.' ? '' : rel, bytes: Number(size) });
    }
  }
  return rows;
}

export function mountPoints(mounts = MOUNTS): Set<string> {
  return new Set(mountLines(mounts).map((f) => f[1] ?? ''));
}

// The per-folder breakdown (its own unit, at idle priority: it walks every agent's files).
export async function scan(host: Host): Promise<void> {
  const started = now();
  const items: Row[] = [];
  const seen = new Map<string, Set<bigint>>(); // storage unit -> extents counted: a shared one counts once
  const mounts = mountPoints();
  for (const a of agentsOf(host)) {
    if (!existsSync(a.path)) continue;
    if (isBtrfs(a.path)) {
      let counted = seen.get(a.storage_unit);
      if (!counted) seen.set(a.storage_unit, (counted = new Set()));
      const sizes = walk(a.path, SCAN_DEPTH, counted, mounts);
      for (const [path, bytes] of Object.entries(sizes)) {
        if (bytes >= SCAN_MIN_BYTES || path === '') items.push({ agent: a.id, path, bytes });
      }
    } else {
      const { out } = await host.run(['du', '-x', '-B1', `--max-depth=${SCAN_DEPTH}`, a.path], {
        timeoutMs: 1_800_000,
      });
      items.push(...breakdown(out, a.id, a.path));
    }
  }
  const took = Math.round(now() - started);
  // what each disk had in use as the scan ended, so the hub can tell growth since from the disk's own overhead
  const units: Record<string, number> = {};
  for (const u of new Set(agentsOf(host).map((a) => a.storage_unit))) {
    const use = u ? usage(u) : null;
    if (use) units[u] = use.used;
  }
  host.store.dump('usage.json', { ...usageOf(host.store), scan: { at: now(), took, items, units, stored: true } });
  host.events.record('scan', 'Storage breakdown updated', `took ${took} s`);
}
