// A board deleted for good by one of its owners: its jobs cancelled and its agents' runs stopped first, then the board
// and everything on it in one transaction, then its uploaded files and its Linear key. Nothing in Linear changes.
import { eq, inArray, or } from 'drizzle-orm';
import { ownedBoard, type BoardRow, type PersonWho } from './access.ts';
import { DocketError, type Ctx } from './ctx.ts';
import { boards, issues, mentionRuns, relations, runs } from './db/schema.ts';
import type { FileStore } from './files.ts';
import { dropKey, type LinearDeps } from './features/linear-sync/index.ts';
import { isRunning } from './runs.ts';

// Whether `typed` names the board: its key (any case) or its name.
export function names(board: BoardRow, typed: string): boolean {
  const t = typed.trim().replace(/\s+/g, ' ');
  return t.toUpperCase() === board.key || t.toLowerCase() === board.name.toLowerCase();
}

export async function deleteBoard(
  ctx: Ctx,
  deps: { files: FileStore; linear: LinearDeps },
  who: PersonWho,
  ref: string,
  typed: string,
): Promise<BoardRow> {
  const board = ownedBoard(ctx, who, ref);
  if (!names(board, typed)) throw new DocketError(`Type ${board.key} to delete the board.`);
  const by = `person:${who.email}`;
  const ids = ctx.db
    .select({ id: issues.id })
    .from(issues)
    .where(eq(issues.board, board.id))
    .all()
    .map((i) => i.id);
  const going = ids.length ? ctx.db.select().from(runs).where(inArray(runs.issue, ids)).all() : [];

  await ctx.jobs.linearSchedule(board.id, false);
  await ctx.jobs.cancelFor(board.id, ids, who.email);
  for (const run of going) {
    if (run.mergeAt) await ctx.jobs.undoMerge(run.id);
    // its agent stops the run's chats; the issue is gone by the time it answers
    if (isRunning(run)) {
      await ctx.jobs.dispatch({ call: 'stopRun', agent: run.agent, issue: run.issue, input: { runId: run.id, by } });
    }
  }

  const ofBoard = ctx.db.select({ id: issues.id }).from(issues).where(eq(issues.board, board.id));
  ctx.db.transaction((tx) => {
    // runs, mention runs and relations have no foreign key yet; everything else goes with the board by cascade
    tx.delete(runs).where(inArray(runs.issue, ofBoard)).run();
    tx.delete(mentionRuns).where(inArray(mentionRuns.issue, ofBoard)).run();
    tx.delete(relations)
      .where(or(inArray(relations.issue, ofBoard), inArray(relations.to, ofBoard)))
      .run();
    tx.delete(boards).where(eq(boards.id, board.id)).run();
  });

  deps.files.forgetBoard(board.id);
  dropKey(deps.linear, board.id);
  ctx.log.info(`board ${board.key} (${board.id}) deleted by ${who.email}: ${ids.length} issues`);
  return board;
}
