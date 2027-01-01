// Disk usage, fill alerts, the disk budget and the per-folder breakdown for the hub's Storage screen (usage.json). The
// reads of the disks themselves are disks.service.ts and stored.service.ts, and the round's check is applier.service.ts.
import { relative } from 'node:path';
import { gigabytes } from '@agentlab/core/size-rules';
import type { Usage, Use } from '@agentlab/core/host';
import { type Disk, gb, type Level, withHeld, worst } from '@agentlab/core/storage';
import { freshStored, measure, placesOf } from '@agentlab/platform/storage/measure';
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import type { Host } from '@/core/host-context.ts';
import { usageOf } from '@/core/utils/disk-budget.ts';
import {
  ALERT_LEVELS,
  CLUSTER_PATH,
  JANITOR_AT,
  MAIN,
  REARM_BELOW,
  SCAN_EVERY_MS,
  SCAN_HOLD_MS,
  SCAN_MIN_BYTES,
} from '@/core/utils/host-settings.ts';
import { now } from '@/core/utils/clock.ts';
import { usageToFile } from '@/core/utils/usage-file.ts';
import type { WatchStore } from '@/core/watch-folder.ts';

const TRIM_HELD = 4e9; // bytes
const TRIM_EVERY_MS = 10 * MINUTE_MS;

export const SCAN_UNIT = 'agentlab-watch-scan';
export const BUDGET_UNIT = 'agentlab-watch-budget';
export const MOUNTS = '/proc/self/mounts';
export type Row = NonNullable<Usage['scan']>['items'][number];

export interface StorageState {
  alerted?: Record<string, number>; // storage key -> level last alerted
  unmounted?: string[];
  wsl?: Level; // the WSL disk's level last seen
  trimmed?: number; // when freed space held back in the agents' disks last started a trim (epoch ms)
}

// The mount points in the text of /proc/self/mounts, in order (the last mount at a path is the one in use).
export function parseMounts(text: string): string[][] {
  return text
    .split('\n')
    .map((l) => l.split(/\s+/))
    .filter((f) => f.length > 1);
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
  // of what files can take: a file system keeps part of its size for itself (btrfs up to a tenth)
  const room = use.used + use.avail;
  const pct = room ? (100 * use.used) / room : 0;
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

// Whether a cleanup finished after `at` (the janitor's closing event), so the breakdown is out of date.
export function cleanedSince(host: Host, at: number): boolean {
  for (const e of host.events.list(undefined, 200)) {
    if (e.at <= at) return false;
    if (e.kind === 'cleanup' && (e.title.startsWith('Cleanup freed') || e.title.startsWith('Cleanup: '))) return true;
  }
  return false;
}

// Whether the breakdown is walked again now. The walk keeps a processor busy for minutes, so on a server with more work
// than processors it waits for a quiet moment, up to SCAN_HOLD_MS.
export function scanDue(scan: { age: number; cleaned: boolean }, server: { load: number; cores: number }): boolean {
  if (scan.age > SCAN_HOLD_MS) return true;
  return server.load <= server.cores && (scan.age > SCAN_EVERY_MS || scan.cleaned);
}

export function startScan(host: Host): Promise<void> {
  return inUnit(host, SCAN_UNIT, 'scan', SCAN_MAX_S);
}

export function startBudget(host: Host): Promise<void> {
  return inUnit(host, BUDGET_UNIT, 'budget', BUDGET_MAX_S);
}

export const SCAN_MAX_S = 2 * 3600; // a breakdown walks every agent's files
export const BUDGET_MAX_S = 15 * 60;
export const STOP_MAX_S = 30; // after its time, or a stop, a unit is killed this long after it was asked to end

const frozenSaid = new Set<string>();

// A unit that was asked to stop and still has not: a process of it is frozen in uninterruptible I/O (a stalling server),
// which not even a kill ends, and its name stays taken until it does. Said once, so the watcher's log is not filled.
function frozen(host: Host, unit: string): void {
  if (frozenSaid.has(unit)) return;
  frozenSaid.add(unit);
  host.events.record(
    'scan',
    `${unit} is stuck`,
    'A process of it is frozen in uninterruptible I/O and cannot be killed; the next run waits until it ends. ' +
      'The server is likely stalling (see the alerts); a reboot clears it.',
    false,
  );
}

// `main.ts <command>` in a transient unit of its own at idle priority, unless one runs already. It ends after `maxS`
// (and is killed STOP_MAX_S later), so a frozen run is cut off and the next one is not held up behind it.
async function inUnit(host: Host, unit: string, command: string, maxS: number): Promise<void> {
  const state = (await host.run(['systemctl', 'is-active', unit])).out;
  if (state === 'active') return;
  if (state === 'deactivating') {
    frozen(host, unit);
    return;
  }
  frozenSaid.delete(unit);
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
      `RuntimeMaxSec=${maxS}`,
      `TimeoutStopSec=${STOP_MAX_S}`,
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

// usage.json is this feature's to write; everyone reads it through src/core/utils/disk-budget.ts.
export function saveUsage(store: WatchStore, usage: Partial<Usage>): void {
  store.dump('usage.json', usageToFile(usage));
}

// The storage page's last breakdown of the agents' folders: [agent, path below its folder, bytes].
export function scannedRows(store: WatchStore): [string, string, number][] {
  const items = usageOf(store)?.scan?.items;
  const rows = Array.isArray(items) ? (items as { agent?: unknown; path?: unknown; bytes?: unknown }[]) : [];
  return rows.flatMap((r): [string, string, number][] =>
    typeof r.agent === 'string' && typeof r.path === 'string' && typeof r.bytes === 'number'
      ? [[r.agent, r.path, r.bytes]]
      : [],
  );
}

// Whether the agents' disks hold back enough freed space for a trim: while agents write all the time, the kernel's own
// discards fall behind by gigabytes an hour.
export function heldDue(held: number, state: StorageState, at: number): boolean {
  return held >= TRIM_HELD && at - (state.trimmed ?? 0) >= TRIM_EVERY_MS;
}

// The disk budget measured now into usage.json (in its own unit: du and docker take seconds). `held`: the freed space the
// agents' disks hold back, read once the rest is measured.
export function measureBudget(host: Host, held: () => number): void {
  const at = now();
  const scan = usageOf(host.store)?.scan;
  const rows = scan?.stored ? scan.items.filter((i) => i.path === '') : [];
  const stored = freshStored(new Map(rows.map((i) => [i.agent, i.bytes])), scan?.at ?? 0, at);
  const measured = measure(placesOf(host.cluster()), undefined, at, stored);
  const budget = withHeld(measured, held());
  saveUsage(host.store, { ...usageOf(host.store), budget });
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
