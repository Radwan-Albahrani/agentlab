// agentlab's one disk budget ([storage] budget): what counts toward it, each part's hard cap, and the levels that warn
// (80%) and block new builds and heavy jobs (95%). The agents' pool is the budget's hard cap: everything agentlab writes
// that can live there does (the agents, the host agent's home, backups), and the pool's disk is the budget minus the
// caps of what can't (Docker's store, releases, queues, logs), so the pool and those never pass the budget together.
// The host's watcher measures it, agentctl and the hub read it.
import { z } from 'zod';

export const WARN_AT = 80; // % of the budget, or of an agent's share: the owner is pushed, the agent told in its T3
export const BLOCK_AT = 95; // %: builds, deploys and heavy jobs are refused until space is freed
export const STALE_S = 15 * 60; // an older measurement is taken again before it decides a build

export const PART_KEYS = [
  'pool',
  'host-agent',
  'backups',
  'images',
  'build-cache',
  'volumes',
  'releases',
  'queues',
  'logs',
] as const;
export type PartKey = (typeof PART_KEYS)[number];

// The parts that live inside the pool; the rest are outside it and counted against the same budget.
export const IN_POOL: ReadonlySet<PartKey> = new Set(['pool', 'host-agent', 'backups']);

export const LABELS: Record<PartKey, string> = {
  pool: 'Agents',
  'host-agent': 'Host agent',
  backups: 'Backups',
  images: "agentlab's Docker images",
  'build-cache': 'Build cache',
  volumes: "agentlab's Docker volumes",
  releases: 'Releases',
  queues: 'Queues',
  logs: 'Logs',
};

// Each part's share of the budget in %, adding up to 100.
export const SHARES: Record<PartKey, number> = {
  pool: 62,
  'host-agent': 12,
  backups: 3,
  images: 14,
  'build-cache': 4,
  volumes: 2,
  releases: 1,
  queues: 1,
  logs: 1,
};

// Each part's hard cap in bytes.
export function caps(budget: number): Record<PartKey, number> {
  const out = {} as Record<PartKey, number>;
  for (const key of PART_KEYS) out[key] = Math.floor((budget * SHARES[key]) / 100);
  return out;
}

// The pool's disk size: the budget less the caps of the parts outside it.
export function poolDisk(budget: number): number {
  const cap = caps(budget);
  return PART_KEYS.filter((k) => IN_POOL.has(k)).reduce((n, k) => n + cap[k], 0);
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

export function summarize(budget: number, bytes: Partial<Record<PartKey, number>>, at: number): Budget {
  const cap = caps(budget);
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

// The biggest parts, as "docker images 30 GB, agents' storage 25 GB, logs 2.0 GB".
export function largest(b: Budget, n = 3): string {
  return [...b.parts]
    .sort((x, y) => y.bytes - x.bytes)
    .slice(0, n)
    .map((p) => `${p.label.toLowerCase()} ${gb(p.bytes)}`)
    .join(', ');
}

// Why `what` (a build, a deploy, a heavy job) may not start, or null: the budget is at its block level, or `adding`
// more bytes would take it past the budget.
export function refusal(b: Budget, what: string, adding = 0): string | null {
  const after = b.used + adding;
  if (b.level !== 'block' && after <= b.budget) return null;
  const biggest = largest(b);
  const why =
    b.level === 'block'
      ? `agentlab uses ${gb(b.used)} of its ${gb(b.budget)} disk budget (${b.pct}%, the limit for new work is ${BLOCK_AT}%)`
      : `it needs about ${gb(adding)} and agentlab uses ${gb(b.used)} of its ${gb(b.budget)} disk budget`;
  return `${what} refused: ${why}. Largest: ${biggest}. Free space (sudo agentctl storage clean) or raise [storage] budget.`;
}

// The folders agentlab keeps inside the agents' pool (<data>/agents, a shared pool image), each a btrfs subvolume in
// POOL_DIR bind-mounted where it belongs; no agent id starts with a dot, so none is an agent's folder.
export const POOL_DIR = '.agentlab';
export type PoolFolderName = 'host-agent' | 'backups';

// [name, where it belongs, its subvolume in the pool]; the host agent's only while it is on.
export function poolFolders(data: string, hostAgentFolder: string): [PoolFolderName, string, string][] {
  const out: [PoolFolderName, string][] = [];
  if (hostAgentFolder) out.push(['host-agent', hostAgentFolder]);
  out.push(['backups', `${data}/backups`]);
  return out.map(([name, path]) => [name, path, `${data}/agents/${POOL_DIR}/${name}`]);
}
