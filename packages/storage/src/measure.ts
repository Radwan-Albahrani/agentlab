// Measuring the budget on the host (as root): disk images by the blocks they hold, folders with du, Docker from its
// own accounting, journald from journalctl. Every part's bytes are what it takes on the host's disk.
import type { ClusterJson } from '@agentlab/cluster';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { sizeBytes } from '@agentlab/cluster';
import { buildCacheBytes, imageBytes, SystemDf, volumeBytes } from './docker.ts';
import { summarize, type Budget, type PartKey } from './index.ts';

export const RELEASES = '/opt/agentlab/releases';
export const BUN_ROOT = '/opt/agentlab/bun';
export const CONTAINER_LOGS = '/var/lib/docker/containers';
export const HOST_AGENT_IMAGE = 'hostagent.img'; // in <data>/disks: the host agent's own capped disk

export interface Places {
  budget: number; // bytes
  pool: number; // the agents' pool's own cap: its disk's size, or the budget for a plain folder
  images: string[]; // the agents' disk images (shared pool or people's disks): their allocated blocks count
  folders: string[]; // the agents' plain folders, when there is no disk image
  hostAgent: string; // the host agent's folder ('' when it is off)
  hostAgentImage: string; // its disk image, counted in place of its folder once it has one
  releases: string[];
  queues: string;
  backups: string;
}

type Listed = ClusterJson & { host_agent?: { folder?: string } };

export function placesOf(c: Listed, releases = RELEASES, bunRoot = BUN_ROOT): Places {
  const budget = sizeBytes(c.storage.budget || '100G');
  const disks = join(c.data, 'disks');
  const perPerson = c.storage.mode === 'per-person';
  const images = perPerson
    ? [...new Set(c.agents.map((a) => a.storage_unit).filter(Boolean))].map((u) => join(disks, `${baseOf(u)}.img`))
    : c.storage.pool_size
      ? [c.storage.pool_image]
      : [];
  const pool = perPerson
    ? images.length * sizeBytes(c.storage.person_size === 'auto' ? '0' : c.storage.person_size || '0')
    : c.storage.pool_size
      ? sizeBytes(c.storage.pool_size)
      : budget;
  return {
    budget,
    pool: pool || budget,
    images,
    folders: images.length ? [] : [join(c.data, 'agents')],
    hostAgent: c.host_agent?.folder ?? '',
    hostAgentImage: join(disks, HOST_AGENT_IMAGE),
    releases: [releases, bunRoot],
    queues: join(c.data, 'queues'),
    backups: join(c.data, 'backups'),
  };
}

function baseOf(path: string): string {
  return path.split('/').filter(Boolean).pop() ?? '';
}

export type Run = (argv: string[], timeoutMs?: number) => { code: number; out: string };

export const run: Run = (argv, timeoutMs = 600_000) => {
  try {
    const p = Bun.spawnSync(argv, { stdout: 'pipe', stderr: 'ignore', timeout: timeoutMs });
    return { code: p.exitCode ?? 1, out: p.stdout.toString() };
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

export function measureParts(p: Places, exec: Run = run): Partial<Record<PartKey, number>> {
  const df = dockerDf(exec);
  const ownImage = existsSync(p.hostAgentImage);
  const pool = p.images.reduce((n, img) => n + allocated(img), 0) + p.folders.reduce((n, f) => n + du(f, exec), 0);
  return {
    pool,
    'host-agent': ownImage ? allocated(p.hostAgentImage) : p.hostAgent ? du(p.hostAgent, exec) : 0,
    images: df ? imageBytes(df) : 0,
    'build-cache': df ? buildCacheBytes(df) : 0,
    volumes: df ? volumeBytes(df) : 0,
    releases: p.releases.reduce((n, r) => n + du(r, exec), 0),
    queues: du(p.queues, exec),
    logs: journalBytes(exec) + containerLogBytes(),
    backups: du(p.backups, exec),
  };
}

export function measure(p: Places, exec: Run = run, at = Date.now() / 1000): Budget {
  return summarize(p.budget, p.pool, measureParts(p, exec), at);
}
