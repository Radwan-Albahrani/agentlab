// agentlab's one disk budget ([storage] budget): what counts toward it, each part's hard cap, and the levels that warn
// (80%) and block new builds and heavy jobs (95%). The host's watcher measures it, agentctl and the hub read it.
import { z } from 'zod';

export const WARN_AT = 80; // % of the budget, or of an agent's share: the owner is pushed, the agent told in its T3
export const BLOCK_AT = 95; // %: builds, deploys and heavy jobs are refused until space is freed
export const STALE_S = 15 * 60; // an older measurement is taken again before it decides a build

export const PART_KEYS = [
  'pool',
  'host-agent',
  'images',
  'build-cache',
  'volumes',
  'releases',
  'queues',
  'logs',
  'backups',
] as const;
export type PartKey = (typeof PART_KEYS)[number];

export const LABELS: Record<PartKey, string> = {
  pool: "Agents' storage",
  'host-agent': 'Host agent',
  images: 'Docker images',
  'build-cache': 'Build cache',
  volumes: 'Check volumes',
  releases: 'Releases',
  queues: 'Queues',
  logs: 'Logs',
  backups: 'Backups',
};

const GIB = 2 ** 30;

// Each part's hard cap in bytes: a share of the budget (the pool's is its own disk size, set in [storage]).
export function caps(budget: number, pool: number): Record<PartKey, number> {
  const share = (pct: number): number => Math.floor((budget * pct) / 100);
  return {
    pool,
    'host-agent': share(20),
    images: share(20),
    'build-cache': Math.min(10 * GIB, share(10)),
    volumes: share(10),
    releases: Math.max(2 * GIB, share(2)),
    queues: share(1),
    logs: share(2),
    backups: share(5),
  };
}

export const Level = z.enum(['ok', 'warn', 'block']);
export type Level = z.infer<typeof Level>;

export function levelOf(used: number, total: number): Level {
  if (total <= 0) return 'ok';
  const pct = (100 * used) / total;
  return pct >= BLOCK_AT ? 'block' : pct >= WARN_AT ? 'warn' : 'ok';
}

export const Part = z.object({
  key: z.enum(PART_KEYS),
  label: z.string(),
  bytes: z.number(),
  cap: z.number(),
});
export type Part = z.infer<typeof Part>;

export const Budget = z.object({
  at: z.number(), // epoch s it was measured
  budget: z.number(), // bytes
  used: z.number(),
  pct: z.number(),
  level: Level,
  parts: z.array(Part),
});
export type Budget = z.infer<typeof Budget>;

export function summarize(budget: number, pool: number, bytes: Partial<Record<PartKey, number>>, at: number): Budget {
  const cap = caps(budget, pool);
  const parts = PART_KEYS.map((key) => ({ key, label: LABELS[key], bytes: bytes[key] ?? 0, cap: cap[key] }));
  const used = parts.reduce((n, p) => n + p.bytes, 0);
  const pct = budget > 0 ? Math.round((1000 * used) / budget) / 10 : 0;
  return { at, budget, used, pct, level: levelOf(used, budget), parts };
}

// The parts past their own cap.
export function overCap(b: Budget): Part[] {
  return b.parts.filter((p) => p.cap > 0 && p.bytes > p.cap);
}

export function gb(bytes: number): string {
  const g = bytes / 1e9;
  return `${g >= 10 ? g.toFixed(0) : g.toFixed(1)} GB`;
}

// Why `what` (a build, a deploy, a heavy job) may not start, or null: the budget is at its block level, or `adding`
// more bytes would take it past the budget.
export function refusal(b: Budget, what: string, adding = 0): string | null {
  const after = b.used + adding;
  if (b.level !== 'block' && after <= b.budget) return null;
  const biggest = [...b.parts]
    .sort((x, y) => y.bytes - x.bytes)
    .slice(0, 3)
    .map((p) => `${p.label.toLowerCase()} ${gb(p.bytes)}`)
    .join(', ');
  const why =
    b.level === 'block'
      ? `agentlab uses ${gb(b.used)} of its ${gb(b.budget)} disk budget (${b.pct}%, the limit for new work is ${BLOCK_AT}%)`
      : `it needs about ${gb(adding)} and agentlab uses ${gb(b.used)} of its ${gb(b.budget)} disk budget`;
  return `${what} refused: ${why}. Largest: ${biggest}. Free space (sudo agentctl storage clean) or raise [storage] budget.`;
}
