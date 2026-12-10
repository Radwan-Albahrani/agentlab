// Whether an issue is closed, and which open issues block it.
import { isClosedType } from '@agentlab/core/docket-model';
import type { Ctx } from '@/entry/docket/ctx.ts';
import type { StatusOf } from '@/features/boards/index.ts';
import { identifier, type IssueRow } from '@/features/issues/index.ts';

const LINEAR_CLOSED = new Set(['completed', 'canceled', 'duplicate']);

// Done, canceled or a duplicate: agents never start it.
export function closed(
  ctx: Ctx,
  issue: Pick<IssueRow, 'board' | 'status'>,
  statusOf: StatusOf = (board, id) => ctx.boards.status(board, id),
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
  const rows = ctx.runs.blockedBy(issueIds);
  const others = new Map(ctx.runs.blockerFacts(rows.map((r) => r.issue).filter(Boolean)).map((i) => [i.id, i]));
  const boardIds = [...new Set([...others.values()].map((i) => i.board))];
  const boardRows = new Map(ctx.runs.boardKeys(boardIds).map((b) => [b.id, b]));
  const statusOf = ctx.boards.statusLookup(boardIds);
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
