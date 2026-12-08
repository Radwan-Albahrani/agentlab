// One database in an agent's folder copied for a backup, run as a child of `agentctl backup run` (backup.ts copyDb), so
// a file that hangs SQLite's open (a FIFO swapped in) costs only this process, which the parent kills on a timeout.
// Usage: bun vacuum.ts <base> <rel> <dst> <busy seconds>
import { SafeFolder } from '@agentlab/platform/files/safe';
import { readdirSync, statSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { vacuumInto } from './sqlite.ts';
import { errorText } from '@agentlab/platform/utils/text';

// Throws unless every file this process opened since `before` (fd numbers) is the database `name` in `folder` or one
// of its own sidecars there: SQLite opens them by path, so a part swapped for a link would show here as another file.
function onlyOwnFiles(folder: SafeFolder, name: string, before: Set<string>): void {
  const own = new Set<string>();
  for (const n of [name, `${name}-wal`, `${name}-shm`, `${name}-journal`]) {
    const st = folder.lstat(n);
    if (st?.isFile()) own.add(`${st.dev}:${st.ino}`);
  }
  for (const fd of readdirSync('/proc/self/fd')) {
    if (before.has(fd)) continue;
    let st;
    try {
      st = statSync(`/proc/self/fd/${fd}`);
    } catch {
      continue;
    }
    if (st.isFile() && !own.has(`${st.dev}:${st.ino}`)) throw new Error(`${name} opened a file outside its folder`);
  }
}

// A consistent copy of the database `rel` below `base` at `dst` (which must not exist yet), reached through open
// folders: never a link or a file it leads to.
export function copyAgentDb(base: string, rel: string, dst: string, busyS: number): void {
  const up = dirname(rel);
  using folder = new SafeFolder(base, up === '.' ? '' : up);
  const name = basename(rel);
  if (!folder.lstat(name)?.isFile()) throw new Error('not a plain file');
  const before = new Set(readdirSync('/proc/self/fd'));
  vacuumInto(folder.path(name), dst, busyS, () => {
    onlyOwnFiles(folder, name, before);
  });
}

if (import.meta.main) {
  const [base = '', rel = '', dst = '', busy = ''] = process.argv.slice(2);
  try {
    copyAgentDb(base, rel, dst, Number(busy));
  } catch (error) {
    console.error(errorText(error));
    process.exit(1);
  }
}
