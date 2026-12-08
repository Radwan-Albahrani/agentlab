// Measuring the budget on the host (as root): the pool by what its filesystem holds, folders with du, agentlab's
// Docker share from Docker's own accounting, journald from journalctl.
import type { ClusterJson } from '@agentlab/cluster';
import { existsSync, readFileSync, readdirSync, statSync, statfsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sizeBytes } from '@agentlab/cluster';
import { buildCacheBytes, imageBytes, SystemDf, volumeBytes } from './docker.ts';
import { summarize, type Budget, type PartKey } from './index.ts';

export const RELEASES = '/opt/agentlab/releases';
export const BUN_ROOT = '/opt/agentlab/bun';
export const CONTAINER_LOGS = '/var/lib/docker/containers';
export const MOUNTS = '/proc/self/mounts';

export interface Places {
  budget: number; // bytes
  pools: string[]; // the agents' disks' mount points (the shared pool, or the people's disks)
  folders: string[]; // the agents' plain folder, when there is no disk
  hostAgent: string; // the host agent's folder ('' when it is off)
  releases: string[];
  queues: string;
  backups: string;
}

export function placesOf(c: ClusterJson, releases = RELEASES, bunRoot = BUN_ROOT): Places {
  const pools =
    c.storage.mode === 'per-person'
      ? [...new Set(c.agents.map((a) => a.storage_unit).filter(Boolean))]
      : c.storage.pool_size
        ? [join(c.data, 'agents')]
        : [];
  return {
    budget: sizeBytes(c.storage.budget || '100g'),
    pools,
    folders: pools.length ? [] : [join(c.data, 'agents')],
    hostAgent: c.host_agent?.folder ?? '',
    releases: [releases, bunRoot],
    queues: join(c.data, 'queues'),
    backups: join(c.data, 'backups'),
  };
}

// The device a path's filesystem is mounted from (the last, longest mount over it), '' when unknown.
export function sourceOf(path: string, mounts = MOUNTS): string {
  const target = resolve(path);
  let best = '';
  let source = '';
  let lines: string[];
  try {
    lines = readFileSync(mounts, 'utf8').split('\n');
  } catch {
    return '';
  }
  for (const line of lines) {
    const [dev, at] = line.split(/\s+/);
    if (!dev || !at) continue;
    if ((target === at || target.startsWith(at === '/' ? '/' : `${at}/`)) && at.length >= best.length) {
      best = at;
      source = dev;
    }
  }
  return source;
}

export type Run = (argv: string[], timeoutMs?: number) => { code: number; out: string };

export const run: Run = (argv, timeoutMs = 600_000) => {
  try {
    const p = Bun.spawnSync(argv, { stdout: 'pipe', stderr: 'ignore', timeout: timeoutMs });
    return { code: p.exitCode, out: p.stdout.toString() };
  } catch {
    return { code: 127, out: '' };
  }
};

// Blocks a file holds on disk (a sparse image counts what it has written), 0 when missing.
export function allocated(path: string): number {
  try {
    return statSync(path).blocks * 512;
  } catch {
    return 0;
  }
}

// Bytes on disk under `path`, one filesystem; 0 when missing.
export function du(path: string, exec: Run = run): number {
  if (!path || !existsSync(path)) return 0;
  const { out } = exec(['du', '-sxB1', path]);
  const n = Number(out.split('\t')[0]);
  return Number.isFinite(n) ? n : 0;
}

// Bytes in use on the filesystem holding `path`.
export function fsUsed(path: string): number {
  const s = statfsSync(path);
  return (s.blocks - s.bfree) * s.bsize;
}

// journalctl --disk-usage: "Archived and active journals take up 485.7M in the file system."
export function journalBytes(exec: Run = run): number {
  const m = /take up ([\d.]+[KMGT]?)/.exec(exec(['journalctl', '--disk-usage'], 30_000).out);
  return m?.[1] ? sizeBytes(m[1]) : 0;
}

// Every container's json-file log (the rendered stacks rotate theirs).
export function containerLogBytes(dir = CONTAINER_LOGS): number {
  let n = 0;
  let ids: string[];
  try {
    ids = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const id of ids) {
    try {
      for (const f of readdirSync(join(dir, id))) if (f.includes('-json.log')) n += allocated(join(dir, id, f));
    } catch {
      // gone meanwhile
    }
  }
  return n;
}

export function dockerDf(exec: Run = run): SystemDf | null {
  const { code, out } = exec(['docker', 'system', 'df', '-v', '--format', 'json'], 120_000);
  if (code !== 0) return null;
  try {
    return SystemDf.parse(JSON.parse(out));
  } catch {
    return null;
  }
}

// The pool holds its agents, and the host agent's home and the backups once they moved in: they are counted as their
// own parts, so the agents' part is what the pool's filesystem holds less them.
export function measureParts(p: Places, exec: Run = run, mounts = MOUNTS): Partial<Record<PartKey, number>> {
  const df = dockerDf(exec);
  const hostAgent = p.hostAgent ? du(p.hostAgent, exec) : 0;
  const backups = du(p.backups, exec);
  const pools = new Set(p.pools.map((m) => sourceOf(m, mounts)).filter(Boolean));
  const inPool = (path: string): boolean => Boolean(path) && pools.has(sourceOf(path, mounts));
  const held = p.pools.reduce((n, m) => n + (existsSync(m) ? fsUsed(m) : 0), 0);
  const moved = (inPool(p.hostAgent) ? hostAgent : 0) + (inPool(p.backups) ? backups : 0);
  return {
    pool: Math.max(0, held - moved) + p.folders.reduce((n, f) => n + du(f, exec), 0),
    'host-agent': hostAgent,
    backups,
    images: df ? imageBytes(df) : 0,
    'build-cache': df ? buildCacheBytes(df) : 0,
    volumes: df ? volumeBytes(df) : 0,
    releases: p.releases.reduce((n, r) => n + du(r, exec), 0),
    queues: du(p.queues, exec),
    logs: journalBytes(exec) + containerLogBytes(),
  };
}

export function measure(p: Places, exec: Run = run, at = Date.now() / 1000): Budget {
  return summarize(p.budget, measureParts(p, exec), at);
}
