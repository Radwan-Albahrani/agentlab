// What others read of issues: finding one by id or identifier, text search, links and who follows.
import { identifierOf } from '@agentlab/core/docket-model';
import { and, eq, inArray } from 'drizzle-orm';
import { findBoard, type BoardRow, type IssueRow } from '../../../docket/access.ts';
import { DocketError, type Ctx } from '../../../entry/docket/ctx.ts';
import { issueById, issuesWhere } from '../../../docket/db/rows.ts';
import { searchMatch } from '../../../docket/db/search.ts';
import { issueLinear, issues, links, redirects, subscribers } from '../../../docket/db/schema.ts';

export type LinkRow = typeof links.$inferSelect;

// An issue by its id, or by its identifier (ENG-12) as a synced one, a numbered one or one that moved boards.
export function findIssue(ctx: Ctx, ref: string): IssueRow | undefined {
  const text = ref.trim();
  const byId = issueById(ctx.db, text);
  if (byId) return byId;
  const ident = identifierOf(text);
  if (!ident) return undefined;
  const synced = issuesWhere(ctx.db, eq(issueLinear.linearKey, text.toUpperCase())).sort(
    (a, b) => Number(a.archived) - Number(b.archived),
  )[0];
  if (synced) return synced;
  const board = findBoard(ctx, ident.key);
  const numbered = board
    ? issuesWhere(ctx.db, and(eq(issues.board, board.id), eq(issues.number, ident.number)))[0]
    : undefined;
  if (numbered) return numbered;
  const moved = ctx.db.select().from(redirects).where(eq(redirects.key, text.toUpperCase())).get();
  return moved ? issueById(ctx.db, moved.issue) : undefined;
}

export function get(ctx: Ctx, id: string): IssueRow {
  const row = issueById(ctx.db, id);
  if (!row) throw new DocketError('No such issue.', 404);
  return row;
}

// The board's live issues whose description or comments hold `q` (any case); titles and keys the page matches itself.
export function searchText(ctx: Ctx, board: BoardRow, q: string): string[] {
  const words = q.trim();
  if (!words) return [];
  return ctx.db
    .select({ id: issues.id })
    .from(issues)
    .where(and(eq(issues.board, board.id), eq(issues.archived, false), searchMatch(words)))
    .limit(500)
    .all()
    .map((r) => r.id);
}

export function linkRows(ctx: Ctx, issue: string): LinkRow[] {
  return linkRowsOf(ctx, [issue]).get(issue) ?? [];
}

// linkRows for many issues at once, by issue id (only those with a link).
export function linkRowsOf(ctx: Ctx, issueIds: string[]): Map<string, LinkRow[]> {
  const out = new Map<string, LinkRow[]>();
  const rows = ctx.db
    .select()
    .from(links)
    .where(and(inArray(links.issue, issueIds), eq(links.gone, false)))
    .all()
    .sort((a, b) => b.at - a.at);
  for (const l of rows) {
    const list = out.get(l.issue) ?? [];
    list.push(l);
    out.set(l.issue, list);
  }
  return out;
}

export function subscribed(ctx: Ctx, issue: string, email: string): boolean {
  return (
    ctx.db
      .select()
      .from(subscribers)
      .where(and(eq(subscribers.issue, issue), eq(subscribers.email, email)))
      .get()?.on ?? false
  );
}
