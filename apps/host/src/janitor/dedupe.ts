// Hardlinks identical package files (node_modules, the package caches) across an agent's workspace and home, the way bun
// and pnpm do when their cache shares a mount with the project: every worktree's, and every copied checkout's,
// node_modules then costs about one copy.
import { createHash } from 'node:crypto';
import { closeSync, existsSync, linkSync, openSync, readSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFile } from '@agentlab/files/safe';

// bun's and pnpm's caches: where the agent image points them (under the workspace), and bun's own default (home)
const CACHES = ['.cache/bun-install', '.cache/pnpm-store', '.bun/install/cache'];
const SKIP = ['.git', '.t3', '.claude', '.codex']; // never package trees; big to walk
const MIN_BYTES = 4096; // smaller files cost a block either way
const SETTLED_S = 3600; // files this new may still be mid-install

export interface PackageFile {
  path: string;
  size: number;
  shape: string; // size, owner, mode and device: only files alike in all of them can share an inode
  inode: string;
  nlink: number;
  mtime: number; // epoch s
}

// One `find` lists every regular file of MIN_BYTES or more under any node_modules or package cache in `tops`, never
// following symlinks: millions of files, many times faster than a stat per file from here.
export function findCommand(tops: readonly string[]): string[] {
  const prune = SKIP.flatMap((name, i) => (i ? ['-o', '-name', name] : ['-name', name]));
  const caches = tops.flatMap((t) => CACHES.flatMap((c) => ['-o', '-path', `${join(t, c)}/*`]));
  return [
    'find',
    ...tops,
    '(',
    ...prune,
    ')',
    '-prune',
    '-o',
    '-type',
    'f',
    '(',
    '-path',
    '*/node_modules/*',
    ...caches,
    ')',
    '-size',
    `+${MIN_BYTES - 1}c`,
    '-printf',
    '%s %U %G %m %D %i %n %T@ %p\\0',
  ];
}

// A line of findCommand's output; undefined for anything else.
export function parseFile(record: string): PackageFile | undefined {
  const m = /^(\d+) (\d+) (\d+) (\d+) (\d+) (\d+) (\d+) ([\d.]+) (.+)$/s.exec(record);
  if (!m) return undefined;
  const [, size, uid, gid, mode, dev, inode, nlink, mtime, path] = m;
  return {
    path: path ?? '',
    size: Number(size),
    shape: `${size}:${uid}:${gid}:${mode}:${dev}`,
    inode: inode ?? '',
    nlink: Number(nlink),
    mtime: Number(mtime),
  };
}

async function* packageFiles(tops: readonly string[]): AsyncGenerator<PackageFile> {
  const there = tops.filter((t) => existsSync(t));
  if (!there.length) return;
  const proc = Bun.spawn(findCommand(there), { stdout: 'pipe', stderr: 'ignore', stdin: 'ignore' });
  const decoder = new TextDecoder();
  let partial = '';
  for await (const chunk of proc.stdout) {
    const records = (partial + decoder.decode(chunk, { stream: true })).split('\0');
    partial = records.pop() ?? '';
    for (const r of records) {
      const file = parseFile(r);
      if (file) yield file;
    }
  }
  await proc.exited;
}

const BUFFER = Buffer.alloc(1 << 20); // one for every file: tens of thousands are hashed in a run

function digest(path: string): string {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  try {
    for (;;) {
      const n = readSync(fd, BUFFER, 0, BUFFER.length, null);
      if (!n) break;
      hash.update(BUFFER.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

// [files linked, bytes freed] across `tops` (an agent's workspace and home: one disk). Only files with the same size,
// owner, mode, device and content become one inode.
export async function dedupe(tops: readonly string[], dry = false, now = Date.now() / 1000): Promise<[number, number]> {
  const byShape = new Map<string, { size: number; inodes: Map<string, { nlink: number; paths: string[] }> }>();
  for await (const f of packageFiles(tops)) {
    if (now - f.mtime < SETTLED_S) continue;
    let group = byShape.get(f.shape);
    if (!group) byShape.set(f.shape, (group = { size: f.size, inodes: new Map() }));
    let inode = group.inodes.get(f.inode);
    if (!inode) group.inodes.set(f.inode, (inode = { nlink: f.nlink, paths: [] }));
    inode.paths.push(f.path);
  }
  let linked = 0;
  let freed = 0;
  for (const { size, inodes } of byShape.values()) {
    if (inodes.size < 2) continue;
    const keep = new Map<string, string>(); // content -> path of the inode everyone else will share
    for (const { nlink, paths } of inodes.values()) {
      const first = paths[0] ?? '';
      let key: string;
      try {
        key = digest(first);
      } catch {
        continue;
      }
      const kept = keep.get(key);
      if (kept === undefined) {
        keep.set(key, first);
        continue;
      }
      let done = 0;
      for (const p of paths) {
        if (!dry) {
          const tmp = `${p}.agentlab-link`;
          try {
            linkSync(kept, tmp);
            replaceFile(tmp, p);
          } catch {
            if (existsSync(tmp)) rmSync(tmp, { force: true });
            continue;
          }
        }
        done += 1;
      }
      linked += done;
      if (done === nlink) freed += size; // the old inode goes only once nothing points to it
    }
  }
  return [linked, freed];
}
