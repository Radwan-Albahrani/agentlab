// Disk usage, fill alerts and the per-folder breakdown for the hub's Storage screen (usage.json).
import { existsSync, readFileSync, readdirSync, statSync, statfsSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import type { ClusterJson } from '@agentlab/platform/cluster';
import type { Usage, Use } from '@agentlab/core/host';
import { agentsOf, type Host } from '../context.ts';
import { unitActive } from '../run.ts';
import {
  ALERT_LEVELS,
  CLUSTER_PATH,
  JANITOR_AT,
  REARM_BELOW,
  SCAN_DEPTH,
  SCAN_EVERY_S,
  SCAN_MIN_BYTES,
} from '../settings.ts';
import { now } from '../store.ts';
import { isBtrfs, walk } from './stored.ts';

export const SCAN_UNIT = 'agentlab-watch-scan';
export const MOUNTS = '/proc/self/mounts';
type Agent = ClusterJson['agents'][number];
type Convert = Usage['converts'][string];
type Row = NonNullable<Usage['scan']>['items'][number];

export interface StorageState {
  alerted?: Record<string, number>; // storage key -> level last alerted
  unmounted?: string[];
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
    host.store.event('alert', `💾 ${label} ${pct.toFixed(0)}% full`, `${(use.avail / 1e9).toFixed(0)} GB left`, false);
    if (change[1] >= JANITOR_AT) {
      await host.enqueue.janitor(`${label} at ${pct.toFixed(0)}%`);
      host.store.event('cleanup', `Cleanup started: ${label} at ${pct.toFixed(0)}%`);
    }
  } else if (change) {
    host.store.event('alert', `${label} back to ${pct.toFixed(0)}%`);
  }
  if (change) alerted[key] = change[1];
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
  for (const e of host.store.events(undefined, 200)) {
    if (e.at <= at) return false;
    if (e.kind === 'cleanup' && (e.title.startsWith('Cleanup freed') || e.title.startsWith('Cleanup: '))) return true;
  }
  return false;
}

export async function startScan(host: Host): Promise<void> {
  if (await unitActive(host.run, SCAN_UNIT)) return;
  await host.run(['systemctl', 'reset-failed', SCAN_UNIT]);
  await host.run([
    'systemd-run',
    '--unit',
    SCAN_UNIT,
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
    join(import.meta.dir, '..', 'main.ts'),
    'scan',
  ]);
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
  const previous = host.store.load('usage.json') as Partial<Usage> | undefined;
  const snapshot = {
    ...previous,
    at: now(),
    disks,
    people,
    units,
    pool,
    converts: await converts(host, agents),
    images: images(host.paths.disks, agents, perPerson, st.pool_image),
  };
  host.store.dump('usage.json', snapshot);
  const unmounted = Object.entries(units)
    .filter(([, use]) => use === null)
    .map(([u]) => u)
    .sort();
  if (unmounted.length && JSON.stringify(state.unmounted) !== JSON.stringify(unmounted)) {
    host.store.event('alert', `Storage not mounted: ${unmounted.join(', ')}`, 'sudo agentctl apply', false);
  }
  state.unmounted = unmounted;
  for (const [unit, use] of Object.entries(units))
    if (use) await alert(host, state, unit, `${basename(unit)} disk`, use);
  await alert(host, state, '_server', 'Server disk', hostUsage(host.paths.data));
  const scan = snapshot.scan;
  const scanned = scan?.stored ? scan.at : 0; // an older scan measured file sizes
  if (now() - scanned > SCAN_EVERY_S || cleanedSince(host, scanned)) await startScan(host);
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
  const snapshot = (host.store.load('usage.json') ?? {}) as Record<string, unknown>;
  host.store.dump('usage.json', { ...snapshot, scan: { at: now(), took, items, units, stored: true } });
  host.store.event('scan', 'Storage breakdown updated', `took ${took} s`);
}
