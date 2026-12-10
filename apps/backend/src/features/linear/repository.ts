// What the Linear sync reads and writes of its own: the boards it syncs, an issue's sync state and its Linear id. The
// rows are the boards' and the issues' (their schemas); the machine decides what a push or a pull does to the state.
import { and, eq, isNull, lt } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Docket } from '@/entry/docket/base.ts';
import { boardLinear, boards } from '@/features/boards/index.ts';
import { issueLinear, issues } from '@/features/issues/index.ts';
import { moveSync, type SyncEvent } from './machine.ts';

export const REPAIR_VERSION = 3; // a board whose last full re-sync is older gets one when the service starts

export interface LinearStore {
  // a push ended: the machine decides what it settles (only the revision it read)
  endPush(issue: string, rev: number, ended: { ok: true } | { ok: false; note: string }): void;
  // a pull took the issue as Linear has it: one that failed to push is not in error any more
  pulled(issue: string): void;
  // the boards whose sync is on
  syncedBoards(): string[];
  // the synced boards whose issues were never all re-read by this version's sync
  unrepairedBoards(): string[];
  // the Linear id of an issue, '' when it is not in Linear
  remoteIdOf(issue: string): string;
  // the Linear ids of the board's issues that are in Linear
  linkedIds(board: string): string[];
  // the board's issues (not archived) that are not in Linear
  unlinked(board: string): string[];
}

export class LinearRepository extends Context.Service<LinearRepository, LinearStore>()('docket/LinearRepository') {
  static readonly layer = Layer.effect(
    LinearRepository,
    Effect.map(Docket, ({ db }) => {
      const settle = (issue: string, event: SyncEvent): void => {
        const row = db.select().from(issueLinear).where(eq(issueLinear.issue, issue)).get();
        if (!row) return;
        const next = moveSync(row.sync, { rev: row.rev, note: row.note }, event);
        db.update(issueLinear).set({ sync: next.state, note: next.note }).where(eq(issueLinear.issue, issue)).run();
      };
      const synced = () =>
        db.select({ id: boardLinear.board }).from(boardLinear).innerJoin(boards, eq(boards.id, boardLinear.board));
      return {
        endPush: (issue, rev, ended) => {
          settle(issue, ended.ok ? { type: 'pushed', rev } : { type: 'failed', rev, note: ended.note });
        },
        pulled: (issue) => {
          settle(issue, { type: 'pulled' });
        },
        syncedBoards: () =>
          synced()
            .where(and(eq(boardLinear.on, true), eq(boards.archived, false)))
            .all()
            .map((b) => b.id),
        unrepairedBoards: () =>
          synced()
            .where(and(eq(boardLinear.on, true), eq(boards.archived, false), lt(boardLinear.repaired, REPAIR_VERSION)))
            .all()
            .map((b) => b.id),
        remoteIdOf: (issue) =>
          db.select({ id: issueLinear.linearId }).from(issueLinear).where(eq(issueLinear.issue, issue)).get()?.id ?? '',
        linkedIds: (board) =>
          db
            .select({ linearId: issueLinear.linearId })
            .from(issues)
            .innerJoin(issueLinear, eq(issueLinear.issue, issues.id))
            .where(eq(issues.board, board))
            .all()
            .flatMap((i) => (i.linearId === null ? [] : [i.linearId])),
        unlinked: (board) =>
          db
            .select({ id: issues.id })
            .from(issues)
            .leftJoin(issueLinear, eq(issueLinear.issue, issues.id))
            .where(and(eq(issues.board, board), eq(issues.archived, false), isNull(issueLinear.linearId)))
            .all()
            .map((i) => i.id),
      };
    }),
  );
}
