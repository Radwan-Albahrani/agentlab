// A board deleted for good by one of its owners: its jobs cancelled and its agents' runs stopped first, then the board
// and everything on it in one transaction, then what it keeps outside docket.db (its uploaded files and its Linear key,
// which `forget` removes). Nothing in Linear changes.
import { namesBoard } from '@agentlab/core/docket-rules';
import { eq } from 'drizzle-orm';
import { DocketError, type Ctx } from '@/entry/docket/ctx.ts';
import { boards } from '@/features/boards/schema.ts';
import type { BoardRow, PersonWho } from '@/features/boards/types.ts';
import { ownedBoard } from './access.ts';

export async function deleteBoard(
  ctx: Ctx,
  forget: (board: string) => void,
  who: PersonWho,
  ref: string,
  typed: string,
): Promise<BoardRow> {
  const board = ownedBoard(ctx, who, ref);
  if (!namesBoard(board, typed)) throw new DocketError(`Type ${board.key} to delete the board.`);
  const by = `person:${who.email}`;
  const ids = ctx.issues.ofBoard(board.id);
  const going = ctx.runs.ofIssues(ids);

  await ctx.jobs.linearSchedule(board.id, false);
  await ctx.jobs.cancelFor(board.id, ids, who.email);
  for (const run of going) {
    if (run.mergeAt) await ctx.jobs.undoMerge(run.id);
    // its agent stops the run's chats; the issue is gone by the time it answers
    if (ctx.above.isRunning(run)) {
      await ctx.jobs.dispatch({ call: 'stopRun', agent: run.agent, issue: run.issue, input: { runId: run.id, by } });
    }
  }

  ctx.db.transaction((tx) => {
    // mention runs and relations have no foreign key yet; everything else goes with the board by cascade
    ctx.mentions.dropOfBoard(board.id);
    ctx.issues.dropRelations(board.id);
    tx.delete(boards).where(eq(boards.id, board.id)).run();
  });

  forget(board.id);
  ctx.log.info(`board ${board.key} (${board.id}) deleted by ${who.email}: ${ids.length} issues`);
  return board;
}
