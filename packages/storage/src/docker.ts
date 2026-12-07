// agentlab's share of Docker, read from `docker system df -v --format json`: its images (agentlab/<name>, and the
// checks' agentlab-<name>), the build cache (only agentlab builds on its hosts) and its volumes.
import { z } from 'zod';

// Every image, container and volume agentlab's checks and tests make carries this label.
export const CHECK_LABEL = 'agentlab.check';

const Image = z.object({
  ID: z.string(),
  Repository: z.string(),
  Tag: z.string(),
  Size: z.string(),
  SharedSize: z.string(),
  UniqueSize: z.string(),
  Containers: z.string(),
});
const Volume = z.object({ Name: z.string(), Labels: z.string(), Size: z.string(), Links: z.string() });
const Cache = z.object({ Size: z.string(), InUse: z.string() });
export const SystemDf = z.object({
  Images: z.array(Image).nullable().default([]),
  Volumes: z.array(Volume).nullable().default([]),
  BuildCache: z.array(Cache).nullable().default([]),
});
export type SystemDf = z.infer<typeof SystemDf>;
export type DfImage = z.infer<typeof Image>;
export type DfVolume = z.infer<typeof Volume>;

const DOCKER_SIZE = /^(\d+(?:\.\d+)?)\s*([kKMGTP]?)i?B$/;
const DOCKER_UNITS: Record<string, number> = { '': 1, k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15 };

// Docker's human sizes ('571.7MB', '12.29kB', '0B'; decimal units) -> bytes; 'N/A' and anything else -> 0.
export function dockerBytes(text: string): number {
  const m = DOCKER_SIZE.exec(text.trim());
  return m ? Math.round(Number(m[1]) * (DOCKER_UNITS[m[2] ?? ''] ?? 1)) : 0;
}

export function isAgentlabImage(repository: string): boolean {
  return repository.startsWith('agentlab/') || repository.startsWith('agentlab-');
}

export function labelsOf(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of text.split(',')) {
    const eq = pair.indexOf('=');
    if (eq > 0) out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
}

export function isAgentlabVolume(v: Pick<DfVolume, 'Name' | 'Labels'>): boolean {
  return v.Name.startsWith('agentlab-') || CHECK_LABEL in labelsOf(v.Labels);
}

// Bytes of agentlab's images: what each holds alone, plus the largest layers they share (counted once).
export function imageBytes(df: SystemDf): number {
  const ours = (df.Images ?? []).filter((i) => isAgentlabImage(i.Repository));
  const unique = ours.reduce((n, i) => n + dockerBytes(i.UniqueSize), 0);
  return unique + Math.max(0, ...ours.map((i) => dockerBytes(i.SharedSize)));
}

export function volumeBytes(df: SystemDf): number {
  return (df.Volumes ?? []).filter(isAgentlabVolume).reduce((n, v) => n + dockerBytes(v.Size), 0);
}

export function buildCacheBytes(df: SystemDf): number {
  return (df.BuildCache ?? []).reduce((n, c) => n + dockerBytes(c.Size), 0);
}
