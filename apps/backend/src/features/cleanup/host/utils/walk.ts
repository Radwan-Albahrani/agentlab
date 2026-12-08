// Folder walks the cleanup shares: what is in a folder, when anything in it last changed, and what removing it frees.
// Agents' folders are walked through open folder handles (SafeFolder), so a link an agent plants is never followed.
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_DEPTH, SafeFolder } from '@agentlab/platform/files/safe';

export interface Entry {
  name: string;
  path: string;
  dir: boolean; // a real folder (a link to one is not)
  link: boolean;
}

export function entries(dir: string): Entry[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .map((e) => ({ name: e.name, path: join(dir, e.name), dir: e.isDirectory(), link: e.isSymbolicLink() }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch {
    return [];
  }
}

// A folder an install brings back: node_modules, or a Python environment by any name (its pyvenv.cfg says so).
export function rebuildableIn(parent: SafeFolder, name: string): boolean {
  if (name === 'node_modules') return true;
  try {
    using sub = parent.folder(name);
    return sub.isFile('pyvenv.cfg');
  } catch {
    return false;
  }
}

// The folder `rel` below `base` opened without following links, or undefined when it isn't a real folder there.
export function open(base: string | SafeFolder, rel: string): SafeFolder | undefined {
  try {
    return new SafeFolder(base, rel);
  } catch {
    return undefined;
  }
}

// The newest modification time under `top`, not looking inside rebuildable folders.
export function newest(top: string): number {
  using folder = new SafeFolder(top, '');
  return newestIn(folder);
}

export function newestIn(top: SafeFolder): number {
  let latest = top.stat().mtimeMs / 1000;
  const visit = (folder: SafeFolder, depth: number): void => {
    for (const e of folder.entries()) {
      if (e.dir) {
        if (depth <= 1 || rebuildableIn(folder, e.name)) continue;
        using sub = open(folder, e.name);
        if (sub) visit(sub, depth - 1);
      } else {
        latest = Math.max(latest, folder.mtime(e.name));
      }
    }
  };
  visit(top, MAX_DEPTH);
  return latest;
}

// Space removing `path` gives back: files linked elsewhere too (bun's store) free nothing.
export function size(path: string): number {
  let total = 0;
  const visit = (dir: string): void => {
    for (const e of entries(dir)) {
      if (e.dir) visit(e.path);
      else {
        try {
          const st = lstatSync(e.path);
          if (st.nlink === 1) total += st.blocks * 512;
        } catch {
          continue;
        }
      }
    }
  };
  visit(path);
  return total;
}

// `name` in an open folder removed with all it holds, never through a link; -> the space it gave back.
export function removeTree(parent: SafeFolder, name: string): number {
  return parent.removeTree(name);
}
