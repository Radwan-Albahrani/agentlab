// Boot-time mount of cluster.json's storage images, before Docker starts (agentlab-disks.service); creating and growing
// them is `agentctl apply`'s job.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { Run } from './run.ts';
import { isMount } from './watch/storage.ts';

interface Loose {
  data?: string;
  storage?: { mode?: string; pool_size?: string; pool_image?: string };
  agents?: { storage_unit?: string }[];
}

// [image, mount point] pairs: the shared pool image, or one image per person's disk.
export function units(cfg: Loose): [string, string][] {
  const st = cfg.storage ?? {};
  const data = cfg.data ?? '/srv/agentlab';
  if ((st.mode ?? 'shared') === 'shared') return st.pool_size ? [[st.pool_image ?? '', `${data}/agents`]] : [];
  const mounts = [...new Set((cfg.agents ?? []).map((a) => a.storage_unit ?? '').filter(Boolean))].sort();
  return mounts.map((m) => [`${data}/disks/${basename(m)}.img`, m]);
}

// Mount options as agentctl's disks: btrfs compressed (its module loaded first: WSL's kernel has it as a module).
export async function options(run: Run, image: string): Promise<string> {
  const { out } = await run(['blkid', '-o', 'value', '-s', 'TYPE', image]);
  if (out.trim() === 'btrfs') {
    await run(['modprobe', 'btrfs']);
    return 'loop,noatime,compress=zstd:1';
  }
  return 'loop,noatime';
}

// Exit code: 1 when any image could not be mounted. `say` and `warn` print a line to stdout and stderr.
export async function mountStorage(
  clusterPath: string,
  run: Run,
  say: (line: string) => void,
  warn: (line: string) => void,
  mounted: (path: string) => boolean = isMount,
): Promise<number> {
  let cfg: Loose;
  try {
    cfg = JSON.parse(readFileSync(clusterPath, 'utf8')) as Loose;
  } catch (error) {
    say(`no cluster.json (${String(error)}); nothing to mount`);
    return 0;
  }
  let failed = 0;
  for (const [image, mount] of units(cfg)) {
    if (mounted(mount)) continue;
    if (existsSync(`${image}.shrink-undo`)) {
      warn(`${image} was mid-shrink: run agentctl apply, which checks it and rolls it back if needed`);
      failed += 1;
      continue;
    }
    if (!existsSync(image)) {
      warn(`${image} missing: run agentctl apply`);
      failed += 1;
      continue;
    }
    mkdirSync(mount, { recursive: true });
    const { code, out } = await run(['mount', '-o', await options(run, image), image, mount]);
    say(code === 0 ? `mounted ${image} at ${mount}` : `${image}: ${out.trim()}`);
    if (code !== 0) failed += 1;
  }
  return failed ? 1 : 0;
}
