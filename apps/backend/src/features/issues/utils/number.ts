// The next number of a board's issues (ENG-12), taken.
import { and, eq } from 'drizzle-orm';
import type { Ctx } from '@/entry/docket/ctx.ts';
import { boards } from '@/features/boards/index.ts';
import { issueLinear, issues } from '@/features/issues/schema.ts';

// One a synced issue already shows as its Linear key is skipped.
export function takeNumber(ctx: Ctx, board: string): number {
  const row = ctx.db.select({ n: boards.nextNumber, key: boards.key }).from(boards).where(eq(boards.id, board)).get();
  let n = row?.n ?? 1;
  const shown = (k: number) =>
    ctx.db
      .select({ id: issues.id })
      .from(issues)
      .innerJoin(issueLinear, eq(issueLinear.issue, issues.id))
      .where(and(eq(issues.board, board), eq(issueLinear.linearKey, `${row?.key ?? ''}-${k}`)))
      .get() !== undefined;
  while (shown(n)) n++;
  ctx.db
    .update(boards)
    .set({ nextNumber: n + 1 })
    .where(eq(boards.id, board))
    .run();
  return n;
}
