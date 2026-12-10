// What a run's stage does to its issue: the status follows it, and a synced board's change goes to Linear.
import { ROLE_OF_STAGE, type Stage, type StatusRole } from '@agentlab/core/docket-model';
import { eq } from 'drizzle-orm';
import { DocketError, type Ctx } from '@/entry/docket/ctx.ts';
import type { BoardRow } from '@/features/boards/index.ts';
import { log, markPending, positionBefore } from '@/entry/docket/legacy/issues.ts';
import { issues, type IssueRow, type PendingStart } from '@/features/issues/index.ts';

export function fresh(ctx: Ctx, id: string): IssueRow {
  const row = ctx.issues.byId(id);
  if (!row) throw new DocketError('No such issue.', 404);
  return row;
}

export function boardRow(ctx: Ctx, id: string): BoardRow {
  const board = ctx.boards.byId(id);
  if (!board) throw new DocketError('No such board.', 404);
  return board;
}

export function setStart(ctx: Ctx, issue: IssueRow, start: PendingStart | null): void {
  ctx.issues.save(issue.id, { start });
}

// A synced board's issue changed here: it goes to Linear as its own job.
export async function pushLinear(ctx: Ctx, board: BoardRow, issue: IssueRow): Promise<void> {
  if (!board.linear.on || !board.linear.team) return;
  markPending(ctx, issue.id);
  await ctx.jobs.linearPush(board.id, issue.id);
}

// The issue's status follows its run's stage (blocked, stopped and failed leave it where it is).
export async function follow(ctx: Ctx, issue: IssueRow, board: BoardRow, stage: Stage, by: string): Promise<void> {
  const role: StatusRole | undefined = ROLE_OF_STAGE[stage];
  if (!role) return;
  const to = ctx.boards.roleStatus(board.id, role);
  if (issue.status === to.id) return;
  const from = ctx.boards.status(board.id, issue.status);
  const now = ctx.now();
  ctx.db
    .update(issues)
    .set({
      status: to.id,
      entered: now,
      updated: now,
      position: positionBefore(ctx, board.id, to.id, undefined, issue.id),
    })
    .where(eq(issues.id, issue.id))
    .run();
  log(ctx, issue.id, 'moved', by, from?.name ?? '', to.name, '', { cause: 'run' });
  await ctx.above.tellClosed(ctx, fresh(ctx, issue.id), board, from, to, by);
  await pushLinear(ctx, board, issue); // else Linear keeps the old state, and its next pull moves the card back
}
