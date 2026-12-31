// The disk budget as the watcher last measured it (usage.json), and why heavy work is refused past it. The storage
// feature writes the file; the throttle reads it here, so a heavy command's process never loads that feature.
import { basename } from 'node:path';
import type { ClusterJson } from '@agentlab/platform/cluster';
import type { Usage } from '@agentlab/core/host';
import { BLOCK_AT, Budget, gb, levelOf, refusal, STALE_MS } from '@agentlab/core/storage';
import type { WatchStore } from '@/core/watch-folder.ts';
import { now } from './clock.ts';
import { usageFromFile } from './usage-file.ts';

// usage.json as it was last written (times in epoch ms).
export function usageOf(store: WatchStore): Partial<Usage> | undefined {
  return usageFromFile(store.load('usage.json'));
}

// The disk budget as last measured, however old; undefined before the first measure.
export function measuredBudget(store: WatchStore): Budget | undefined {
  const got = Budget.safeParse(usageOf(store)?.budget);
  return got.success ? got.data : undefined;
}

// The disk budget as last measured, while it is fresh; undefined otherwise (a hot path never measures).
export function lastBudget(store: WatchStore, at = now()): Budget | undefined {
  const got = measuredBudget(store);
  return got && at - got.at <= STALE_MS ? got : undefined;
}

// Why `what` may not start now: the budget, as last measured, is at its block level; null when it may.
export function budgetRefusal(store: WatchStore, what: string, at = now()): string | null {
  const b = lastBudget(store, at);
  return b ? refusal(b, what) : null;
}

// The part of the disk agents live on: on a shared pool what they hold and what they can still write (their planned share
// of it is no limit), each person's own disk otherwise.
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
    const pool = b && at - b.at <= STALE_MS ? b.parts.find((p) => p.key === 'pool') : undefined;
    if (!b || !pool?.cap || !agents.length) return [];
    const avail = usage?.pool && at - (usage.at ?? 0) <= STALE_MS ? usage.pool.avail : Infinity;
    const left = Math.max(0, Math.min(b.budget - b.used, avail));
    return [
      {
        key: 'pool',
        label: "The agents' storage",
        agents: agents.map((a) => a.id),
        used: pool.bytes,
        size: pool.bytes + left,
      },
    ];
  }
  if (!usage?.units || at - (usage.at ?? 0) > STALE_MS) return [];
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
export function heavyRefusals(store: WatchStore, cluster: Placed, what: string, at = now()): Map<string, string> {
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
