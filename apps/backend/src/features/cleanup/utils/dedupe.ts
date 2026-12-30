// What the package-file dedupe knows (dedupe.service.ts does it): hardlinks identical package files (node_modules, the
// package caches) across an agent's workspace and home, the way bun and pnpm do when their cache shares a mount with the
// project: every worktree's, and every copied checkout's, node_modules then costs about one copy.
import { join } from 'node:path';
import { HOUR_MS, SECOND_MS } from '@agentlab/platform/utils/time';

// bun's and pnpm's caches: where the agent image points them (under the workspace), and bun's own default (home)
const CACHES = ['.cache/bun-install', '.cache/pnpm-store', '.bun/install/cache'];
const SKIP = ['.git', '.t3', '.claude', '.codex']; // never package trees; big to walk
const MIN_BYTES = 4096; // smaller files cost a block either way
export const SETTLED_MS = HOUR_MS; // files this new may still be mid-install
export const SHARED_FOR_MS = 6 * HOUR_MS; // an agent's files shared this lately are not read again

export interface PackageFile {
  path: string;
  size: number;
  shape: string; // size, owner, mode and device: only files alike in all of them can share an inode
  inode: string;
  nlink: number;
  mtime: number; // epoch ms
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
    mtime: Math.round(Number(mtime) * SECOND_MS), // find prints epoch seconds
  };
}

// A regular file's inode as find prints it; undefined for anything else.
export function inodeOf(st: { isFile: () => boolean; ino: number | bigint } | undefined): string | undefined {
  return st?.isFile() ? String(st.ino) : undefined;
}

export interface Group {
  size: number;
  inodes: Map<string, { nlink: number; paths: string[] }>;
}

// The files a stream of findCommand's NUL-ended records names.
export async function* packageFiles(stream: AsyncIterable<Uint8Array>): AsyncGenerator<PackageFile> {
  const decoder = new TextDecoder();
  let partial = '';
  for await (const chunk of stream) {
    const records = (partial + decoder.decode(chunk, { stream: true })).split('\0');
    partial = records.pop() ?? '';
    for (const r of records) {
      const f = parseFile(r);
      if (f) yield f;
    }
  }
}

// Orders findCommand's records so files of one shape sit together, and those of one inode within them (run with
// LC_ALL=C); it spills to `dir`, so millions of paths never sit in memory.
export function sortCommand(dir: string): string[] {
  return ['sort', '-z', '-S', '128M', '--parallel=2', '--compress-program=gzip', '-T', dir];
}

// The files of one shape at a time, by inode, from files in sortCommand's order; those still mid-install (`now` is epoch
// ms) are left out. Only one shape's paths are ever held.
export async function* groups(files: AsyncIterable<PackageFile>, now: number): AsyncGenerator<Group> {
  let shape = '';
  let group: Group | undefined;
  for await (const f of files) {
    if (now - f.mtime < SETTLED_MS) continue;
    if (!group || f.shape !== shape) {
      if (group) yield group;
      shape = f.shape;
      group = { size: f.size, inodes: new Map() };
    }
    let inode = group.inodes.get(f.inode);
    if (!inode) group.inodes.set(f.inode, (inode = { nlink: f.nlink, paths: [] }));
    inode.paths.push(f.path);
  }
  if (group) yield group;
}
