// Writing a comment into an issue's threads (one level of replies, like Linear's) and telling the issue's followers.
import { handlesIn } from '@agentlab/core/docket-model';
import { DocketError, type Ctx } from '@/entry/docket/ctx.ts';
import { newId } from '@/core/utils/ids.ts';
import { canRead, type BoardRow } from '@/features/boards/index.ts';
import { log, subscribe, type IssueRow } from '@/features/issues/index.ts';
import type { CommentRow } from '@/features/comments/repository.ts';
import type { CommentAuthor } from '@/features/comments/schema.ts';

export function authorKey(author: CommentAuthor): string {
  if (author.kind === 'linear') return `linear:${author.id}`;
  if (author.kind === 'person') return `person:${author.email}`;
  return author.companion ? `agent:${author.agent}/${author.companion}` : `agent:${author.agent}`;
}

// The thread a reply goes in: its parent's thread (one level), on the same issue.
export function rootOf(ctx: Ctx, issue: string, parent: string): string {
  if (!parent) return '';
  const up = ctx.comments.byId(parent);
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
  if (opts.id && (!/^[\w-]{8,64}$/.test(opts.id) || ctx.comments.byId(opts.id)))
    throw new DocketError('That comment exists.');
  const row = ctx.comments.insert({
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
  });
  // a reply opens its resolved thread again
  if (row.parent) ctx.comments.update(row.parent, { resolved: 0, resolvedBy: '' });
  const name = author.kind === 'linear' ? author.name : authorKey(author);
  log(ctx, issue.id, 'commented', authorKey(author), '', '', `${name}: ${body.slice(0, 200)}`);
  ctx.issues.save(issue.id, { updated: ctx.now() });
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
  for (const email of ctx.above.followers(ctx, issue.id)) {
    if (skip.has(email) || (row.author.kind === 'person' && row.author.email === email)) continue;
    if (!canRead(ctx, { kind: 'person', email, admin: false }, issue)) continue;
    await ctx.above.addNotice(ctx, {
      person: email,
      board,
      issue,
      kind: 'reply',
      by: authorKey(row.author),
      comment: row.id,
    });
  }
}
