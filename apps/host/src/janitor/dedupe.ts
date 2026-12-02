// Hardlinks identical package files (node_modules, the package caches) across an agent's workspace and home, the way bun
// and pnpm do when their cache shares a mount with the project: every worktree's, and every copied checkout's,
// node_modules then costs about one copy.
import { createHash } from 'node:crypto';
import { existsSync, linkSync, lstatSync, openSync, readSync, closeSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFile } from '@agentlab/files/safe';

const PACKAGE_DIRS = new Set(['node_modules']);
// bun's and pnpm's caches: where the agent image points them (under the workspace), and bun's own default (home)
const CACHES = ['.cache/bun-install', '.cache/pnpm-store', '.bun/install/cache'];
const SKIP = new Set(['.git', '.t3', '.claude', '.codex']); // never package trees; big to walk
const MIN_BYTES = 4096; // smaller files cost a block either way
const SETTLED_S = 3600; // files this new may still be mid-install

function children(dir: string): { name: string; dir: boolean }[] {
  try {
    return readdirSync(dir, { withFileTypes: true }).map((e) => ({ name: e.name, dir: e.isDirectory() }));
  } catch {
    return [];
  }
}

// Regular files under any node_modules or package cache in `tops`, never following symlinks.
function* files(tops: readonly string[]): Generator<string> {
  const roots = tops.flatMap((t) => CACHES.map((c) => join(t, c)));
  const rootSet = new Set(roots);
  const find = (dir: string): void => {
    for (const e of children(dir)) {
      if (!e.dir || SKIP.has(e.name)) continue; // a Dirent's own type: a link to a folder is no folder here
      const path = join(dir, e.name);
      if (PACKAGE_DIRS.has(e.name)) roots.push(path);
      else if (!rootSet.has(path)) find(path);
    }
  };
  for (const top of tops) find(top);
  for (const root of roots) {
    const stack = [root];
    while (stack.length) {
      const dir = stack.pop() ?? '';
      for (const e of children(dir)) {
        const path = join(dir, e.name);
        if (e.dir) stack.push(path);
        else yield path;
      }
    }
  }
}

function digest(path: string): string {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

// [files linked, bytes freed] across `tops` (an agent's workspace and home: one disk). Only files with the same size,
// owner, mode, device and content become one inode.
export function dedupe(tops: readonly string[], dry = false, now = Date.now() / 1000): [number, number] {
  const byShape = new Map<string, { size: number; inodes: Map<bigint, { nlink: number; paths: string[] }> }>();
  for (const p of files(tops)) {
    let st;
    try {
      st = lstatSync(p, { bigint: true });
    } catch {
      continue;
    }
    const size = Number(st.size);
    if (!st.isFile() || size < MIN_BYTES || now - Number(st.mtimeMs) / 1000 < SETTLED_S) continue;
    const shape = `${size}:${st.uid}:${st.gid}:${st.mode}:${st.dev}`;
    let group = byShape.get(shape);
    if (!group) byShape.set(shape, (group = { size, inodes: new Map() }));
    let inode = group.inodes.get(st.ino);
    if (!inode) group.inodes.set(st.ino, (inode = { nlink: Number(st.nlink), paths: [] }));
    inode.paths.push(p);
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
