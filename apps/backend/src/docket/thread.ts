// Writing a comment into an issue's threads (one level of replies, like Linear's) and telling the issue's followers.
import { handlesIn } from '@agentlab/core/docket-model';
import { and, eq } from 'drizzle-orm';
import { canRead, type BoardRow, type IssueRow } from './access.ts';
import { DocketError, type Ctx } from '../entry/docket/ctx.ts';
import { newId } from './db/rows.ts';
import { comments, issues, type CommentAuthor } from './db/schema.ts';
import { log } from './history.ts';
import { addNotice, followers } from './inbox.ts';
import { subscribe } from '../features/issues/index.ts';

export type CommentRow = typeof comments.$inferSelect;

export function authorKey(author: CommentAuthor): string {
  if (author.kind === 'linear') return `linear:${author.id}`;
  if (author.kind === 'person') return `person:${author.email}`;
  return author.companion ? `agent:${author.agent}/${author.companion}` : `agent:${author.agent}`;
}

export function commentById(ctx: Ctx, id: string): CommentRow | undefined {
  return ctx.db.select().from(comments).where(eq(comments.id, id)).get();
}

// The thread a reply goes in: its parent's thread (one level), on the same issue.
export function rootOf(ctx: Ctx, issue: string, parent: string): string {
  if (!parent) return '';
  const up = commentById(ctx, parent);
  if (!up || up.issue !== issue) throw new DocketError('No such thread.');
  return up.parent || up.id;
}

export function insertComment(
  ctx: Ctx,
  issue: IssueRow,
  author: CommentAuthor,
  text: string,
  parent: string,
  opts: { id?: string | undefined; created?: number; linearId?: string } = {},
): CommentRow {
  const body = text.trim().slice(0, 20_000);
  if (!body) throw new DocketError('Write something first.');
  if (opts.id && (!/^[\w-]{8,64}$/.test(opts.id) || commentById(ctx, opts.id)))
    throw new DocketError('That comment exists.');
  const values: typeof comments.$inferInsert = {
    id: opts.id ?? newId(),
    issue: issue.id,
    parent: rootOf(ctx, issue.id, parent),
    body,
    author,
    created: opts.created ?? ctx.now(),
    edited: 0,
    deleted: false,
    mentions: handlesIn(body),
    linearId: opts.linearId ?? '',
    linearPending: '',
    shared: false,
    resolved: 0,
    resolvedBy: '',
    linearResolved: false,
  };
  const row: CommentRow = ctx.db.insert(comments).values(values).returning().get();
  // a reply opens its resolved thread again
  if (row.parent) ctx.db.update(comments).set({ resolved: 0, resolvedBy: '' }).where(eq(comments.id, row.parent)).run();
  const name = author.kind === 'linear' ? author.name : authorKey(author);
  log(ctx, issue.id, 'commented', authorKey(author), '', '', `${name}: ${body.slice(0, 200)}`);
  ctx.db.update(issues).set({ updated: ctx.now() }).where(eq(issues.id, issue.id)).run();
  if (author.kind === 'person') subscribe(ctx, issue.id, author.email);
  return row;
}

// A new comment on an issue someone follows: a reply notice for each follower who can still read it (not its writer,
// nor anyone it already mentioned).
export async function tellFollowers(
  ctx: Ctx,
  issue: IssueRow,
  board: BoardRow,
  row: CommentRow,
  skip: ReadonlySet<string>,
): Promise<void> {
  for (const email of followers(ctx, issue.id)) {
    if (skip.has(email) || (row.author.kind === 'person' && row.author.email === email)) continue;
    if (!canRead(ctx, { kind: 'person', email, admin: false }, issue)) continue;
    await addNotice(ctx, {
      person: email,
      board,
      issue,
      kind: 'reply',
      by: authorKey(row.author),
      comment: row.id,
    });
  }
}

export function threadOf(ctx: Ctx, issue: string, root: string): CommentRow[] {
  return ctx.db
    .select()
    .from(comments)
    .where(and(eq(comments.issue, issue), eq(comments.parent, root)))
    .all()
    .sort((a, b) => a.created - b.created);
}
