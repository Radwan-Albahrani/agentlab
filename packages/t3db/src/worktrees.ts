// Which chats use each worktree and how recently, for the host's cleanup of the host agent's T3 worktrees: a worktree
// may go once every chat on it is archived or deleted, or none has run for days, and never while one runs.
import { existsSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { epoch, isOpen, readT3 } from './index.ts';
import { Run, Thread } from './schema.ts';
import { limited } from './stopped.ts';

export interface WorktreeUse {
  running: boolean; // a chat on it has a run without an end, or a usage limit paused it lately
  open: number; // its chats not archived or deleted
  last: number; // epoch s its open chats last started or ended a run (their creation when none ran)
}

export const PAUSED_S = 7 * 24 * 3600; // a chat a usage limit stopped this recently goes on after the reset

// Per worktree path (as T3 recorded it); undefined when T3 has no database at `path` yet.
export function worktreeUse(path: string, now: number = Date.now() / 1000): Map<string, WorktreeUse> | undefined {
  if (!existsSync(path)) return undefined;
  return readT3(path, (db) => {
    const runs = new Map(
      db
        .select({
          thread: Run.threadId,
          last: sql<string | null>`max(max(coalesce(${Run.requestedAt}, '')), max(coalesce(${Run.completedAt}, '')))`,
          unfinished: sql<number>`count(*) filter (where ${isOpen()})`,
        })
        .from(Run)
        .groupBy(Run.threadId)
        .all()
        .map((r) => [r.thread, r]),
    );
    const paused = new Set(limited(db, now, PAUSED_S).map((x) => x.thread));
    const out = new Map<string, WorktreeUse>();
    const threads = db
      .select({
        thread: Thread.threadId,
        created: Thread.createdAt,
        deleted: Thread.deletedAt,
        payload: Thread.payload,
      })
      .from(Thread)
      .all();
    for (const { thread, created, deleted, payload } of threads) {
      const wt = payload['worktreePath'];
      if (typeof wt !== 'string' || !wt) continue;
      const use = out.get(wt) ?? { running: false, open: 0, last: 0 };
      const run = runs.get(thread);
      if ((run?.unfinished ?? 0) > 0 || paused.has(thread)) use.running = true;
      if (!(deleted ?? payload['deletedAt']) && !payload['archivedAt']) {
        use.open += 1;
        use.last = Math.max(use.last, epoch(run?.last || created));
      }
      out.set(wt, use);
    }
    return out;
  });
}
