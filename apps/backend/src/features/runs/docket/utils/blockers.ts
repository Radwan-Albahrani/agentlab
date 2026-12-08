// Whether an issue is closed, and which open issues block it.
import { isClosedType } from '@agentlab/core/docket-model';
import { and, eq, inArray } from 'drizzle-orm';
import type { IssueRow } from '../../../../docket/access.ts';
import type { Ctx } from '../../../../entry/docket/ctx.ts';
import { boards, issueLinear, issues, relations } from '../../../../docket/db/schema.ts';
import { identifier } from '../../../../docket/inbox.ts';
import { statusById, statusLookup, type StatusOf } from '../../../boards/index.ts';

const LINEAR_CLOSED = new Set(['completed', 'canceled', 'duplicate']);

// Done, canceled or a duplicate: agents never start it.
export function closed(
  ctx: Ctx,
  issue: Pick<IssueRow, 'board' | 'status'>,
  statusOf: StatusOf = (board, id) => statusById(ctx, board, id),
): boolean {
  return isClosedType(statusOf(issue.board, issue.status)?.type);
}

// The open issues that block this one, by identifier: on the board (not archived or closed), or only in Linear (by
// its state there).
export function waitingOn(ctx: Ctx, issueId: string): string[] {
  return waitingOnAll(ctx, [issueId]).get(issueId) ?? [];
}

// waitingOn for many issues at once, by issue id.
export function waitingOnAll(ctx: Ctx, issueIds: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const rows = ctx.db
    .select()
    .from(relations)
    .where(and(inArray(relations.to, issueIds), eq(relations.type, 'blocks'), eq(relations.gone, false)))
    .all();
  const others = new Map(
    ctx.db
      .select({
        id: issues.id,
        board: issues.board,
        status: issues.status,
        number: issues.number,
        linearKey: issueLinear.linearKey,
        archived: issues.archived,
      })
      .from(issues)
      .leftJoin(issueLinear, eq(issueLinear.issue, issues.id))
      .where(inArray(issues.id, rows.map((r) => r.issue).filter(Boolean)))
      .all()
      .map((i) => [i.id, i]),
  );
  const boardIds = [...new Set([...others.values()].map((i) => i.board))];
  const boardRows = new Map(
    ctx.db
      .select({ id: boards.id, key: boards.key })
      .from(boards)
      .where(inArray(boards.id, boardIds))
      .all()
      .map((b) => [b.id, b]),
  );
  const statusOf = statusLookup(ctx, boardIds);
  for (const r of rows) {
    const list = out.get(r.to) ?? [];
    out.set(r.to, list);
    if (!r.issue) {
      if (r.ref && !LINEAR_CLOSED.has(r.ref.type)) list.push(r.ref.identifier);
      continue;
    }
    const other = others.get(r.issue);
    if (!other || other.archived || closed(ctx, other, statusOf)) continue;
    const board = boardRows.get(other.board);
    if (board) list.push(identifier(board, other));
  }
  return out;
}
