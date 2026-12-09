// What the Linear sync does with an issue's sync state and with the boards it syncs: the machine moves the state, the
// rows are the boards' and the issues'.
import { and, eq, lt } from 'drizzle-orm';
import type { Writer } from '../../../utils/database.ts';
import { boardLinear, boards } from '../../boards/index.ts';
import { issueLinear } from '../../issues/index.ts';
import { moveSync, type SyncEvent } from '../machine.ts';

// A push ended: the machine decides what it settles (only the revision it read).
export function endPush(
  db: Writer,
  issue: string,
  rev: number,
  ended: { ok: true } | { ok: false; note: string },
): void {
  const row = db.select().from(issueLinear).where(eq(issueLinear.issue, issue)).get();
  if (!row) return;
  const event: SyncEvent = ended.ok ? { type: 'pushed', rev } : { type: 'failed', rev, note: ended.note };
  const next = moveSync(row.sync, { rev: row.rev, note: row.note }, event);
  db.update(issueLinear).set({ sync: next.state, note: next.note }).where(eq(issueLinear.issue, issue)).run();
}

// A pull took the issue as Linear has it: one that failed to push is not in error any more.
export function pulled(db: Writer, issue: string): void {
  const row = db.select().from(issueLinear).where(eq(issueLinear.issue, issue)).get();
  if (!row) return;
  const next = moveSync(row.sync, { rev: row.rev, note: row.note }, { type: 'pulled' });
  db.update(issueLinear).set({ sync: next.state, note: next.note }).where(eq(issueLinear.issue, issue)).run();
}

export const REPAIR_VERSION = 3; // a board whose last full re-sync is older gets one when the service starts

// The boards whose sync is on.
export function linearBoards(db: Writer): string[] {
  return db
    .select({ id: boardLinear.board })
    .from(boardLinear)
    .innerJoin(boards, eq(boards.id, boardLinear.board))
    .where(and(eq(boardLinear.on, true), eq(boards.archived, false)))
    .all()
    .map((b) => b.id);
}

// The synced boards whose issues were never all re-read by this version's sync.
export function unrepaired(db: Writer): string[] {
  return db
    .select({ id: boardLinear.board })
    .from(boardLinear)
    .innerJoin(boards, eq(boards.id, boardLinear.board))
    .where(and(eq(boardLinear.on, true), eq(boards.archived, false), lt(boardLinear.repaired, REPAIR_VERSION)))
    .all()
    .map((b) => b.id);
}
