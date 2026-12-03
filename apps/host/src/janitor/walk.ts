// Folder walks the cleanup shares: what is in a folder, when anything in it last changed, and what removing it frees.
import { existsSync, lstatSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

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

export const mtime = (path: string): number => lstatSync(path).mtimeMs / 1000;

// A folder an install brings back: node_modules, or a Python environment by any name (its pyvenv.cfg says so).
export function rebuildable(e: Entry): boolean {
  return (
    !e.link &&
    (e.name === 'node_modules' || (existsSync(`${e.path}/pyvenv.cfg`) && statSync(`${e.path}/pyvenv.cfg`).isFile()))
  );
}

// The newest modification time under `top`, not looking inside rebuildable folders.
export function newest(top: string): number {
  let latest = statSync(top).mtimeMs / 1000;
  const visit = (dir: string): void => {
    for (const e of entries(dir)) {
      if (e.dir) {
        if (!rebuildable(e)) visit(e.path);
      } else {
        try {
          latest = Math.max(latest, mtime(e.path));
        } catch {
          continue;
        }
      }
    }
  };
  visit(top);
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
