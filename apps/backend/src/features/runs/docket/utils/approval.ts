// The agent's owner OKs an issue's text before a run when someone else wrote it or changed it since they did.
import { actorKey } from '@agentlab/core/docket-model';
import { eq } from 'drizzle-orm';
import type { BoardRow, IssueRow } from '../../../../docket/access.ts';
import type { Ctx } from '../../../../entry/docket/ctx.ts';
import { issues, type PendingStart } from '../../../../docket/db/schema.ts';
import { log, nameOf } from '../../../../docket/history.ts';
import { addNotice } from '../../../../docket/inbox.ts';
import { setStart } from './follow.ts';

export function textOf(issue: Pick<IssueRow, 'title' | 'body'>): string {
  return `${issue.title}\n${issue.body}`;
}

// The same text once Linear's markdown rewrites are undone: its bullets (- * +), line ends, trailing spaces, escapes
// and blank-line runs. Only the words count as a change.
export function sameWords(a: string, b: string): boolean {
  const plain = (t: string) =>
    t
      .replace(/\r\n?/g, '\n')
      .replace(/\\([\\`*_{}[\]()#+\-.!>|~])/g, '$1')
      .replace(/^(\s*)[-*+](\s)/gm, '$1-$2')
      .replace(/[ \t]+$/gm, '')
      .replace(/\n{2,}/g, '\n\n')
      .trim();
  return plain(a) === plain(b);
}

// who, as an ask's `about` ('' who: unknown); undefined when the text is the owner's.
export function unapprovedBy(issue: IssueRow, owner: string): PendingStart['about'] {
  if (issue.approved?.by === owner && sameWords(issue.approved.text, textOf(issue))) return undefined;
  const who = issue.approved?.by ? `person:${issue.approved.by}` : issue.linearId ? '' : actorKey(issue.creator);
  return { reason: 'text', who };
}

// An ask's reason in words, with each name as it is now.
export function startWhy(ctx: Ctx, about: NonNullable<PendingStart['about']>): string {
  if (about.reason === 'readied') return `${nameOf(ctx, about.who)} readied it.`;
  if (about.reason === 'board') return 'The board starts runs on your Start.';
  return `${about.who ? nameOf(ctx, about.who) : 'Someone else'} wrote it: it runs on this text, as it is now.`;
}

export function approve(ctx: Ctx, issue: IssueRow, owner: string): void {
  ctx.db
    .update(issues)
    .set({ approved: { by: owner, text: textOf(issue) } })
    .where(eq(issues.id, issue.id))
    .run();
}

export async function askStart(
  ctx: Ctx,
  issue: IssueRow,
  board: BoardRow,
  owner: string,
  by: string,
  about: NonNullable<PendingStart['about']>,
) {
  const why = startWhy(ctx, about);
  setStart(ctx, issue, { state: 'ask', by, at: ctx.now(), why, about });
  log(ctx, issue.id, 'asked', 'pipeline', '', '', `start: ${why}`);
  await addNotice(ctx, { person: owner, board, issue, kind: 'ask', by: 'pipeline' });
}
