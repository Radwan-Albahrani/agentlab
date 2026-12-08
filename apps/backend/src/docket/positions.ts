// Where an issue sits in its status: floats like Linear's sortOrder, so a move writes one number; a gap too small to
// split renumbers the status.
import { and, eq } from 'drizzle-orm';
import type { Ctx } from '../entry/docket/ctx.ts';
import { issues } from './db/schema.ts';

function peers(ctx: Ctx, board: string, status: string, skip: string) {
  return ctx.db
    .select({ id: issues.id, position: issues.position, created: issues.created })
    .from(issues)
    .where(and(eq(issues.board, board), eq(issues.status, status), eq(issues.archived, false)))
    .all()
    .filter((i) => i.id !== skip)
    .sort((a, b) => a.position - b.position || a.created - b.created);
}

// A position in `status` just before issue `before` (undefined, or not there: at the end).
export function positionBefore(ctx: Ctx, board: string, status: string, before: string | undefined, skip = ''): number {
  const list = peers(ctx, board, status, skip);
  const at = before === undefined ? -1 : list.findIndex((i) => i.id === before);
  if (at < 0) return list.length ? (list.at(-1)?.position ?? 0) + 1 : 1;
  const hi = list[at]?.position ?? 0;
  const lo = at > 0 ? (list[at - 1]?.position ?? hi - 2) : hi - 2;
  if (hi - lo < 1e-6) {
    list.forEach((i, n) => {
      ctx.db
        .update(issues)
        .set({ position: n + 1 })
        .where(eq(issues.id, i.id))
        .run();
    });
    return positionBefore(ctx, board, status, before, skip);
  }
  return (lo + hi) / 2;
}
