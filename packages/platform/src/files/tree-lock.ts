// One at a time over a checkout's files, across processes: the code index's build and a fast-forward of the main
// checkout. A build that the files change under is thrown away.
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { edge } from '../io/edge.ts';
import { HOUR_MS } from '../utils/time.ts';

export const TREE_LOCK = 'agentlab-tree.lock'; // in the repository's git folder, holding its owner's process id
const STALE_MS = HOUR_MS; // longer than any build: a restarted container gives the owner's process id to another program

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Takes the lock of the repository whose git folder this is: its release, or undefined while another process holds it.
export const lockTreeEffect = (gitDir: string): Effect.Effect<(() => void) | undefined> =>
  Effect.sync(() => {
    const path = join(gitDir, TREE_LOCK);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        writeFileSync(path, `${process.pid}`, { flag: 'wx' });
        return () => {
          rmSync(path, { force: true });
        };
      } catch {
        let holder = 0;
        try {
          holder = Number(readFileSync(path, 'utf8'));
        } catch {
          // released meanwhile, or no such folder
        }
        const age = Date.now() - (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0);
        if (holder > 0 && age < STALE_MS && alive(holder)) return undefined;
        rmSync(path, { force: true }); // its owner was killed
      }
    }
    return undefined;
  });

export function lockTree(gitDir: string): (() => void) | undefined {
  return edge.sync(lockTreeEffect(gitDir));
}
