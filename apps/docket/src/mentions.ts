// Companions at work on Docket: a person's @mention of one of their own companions (or of their agent itself) runs it on
// their own agent, in that role, with the issue as context. Its chat gets the companion's tools through the MCP server
// and answers in the thread with the comment tool; the agent reports the run (started, answered, failed). The asker
// hears of the answer in their inbox, never in a chat app.
import type { toDocket } from '@agentlab/contracts/docket-link';
import { and, desc, eq } from 'drizzle-orm';
import type { z } from 'zod';
import type { BoardRow, IssueRow } from './access.ts';
import { newId } from './boards.ts';
import { DocketError, type Ctx } from './ctx.ts';
import { boards, comments, issues, mentionRuns } from './db/schema.ts';
import { actorName, log } from './history.ts';
import { addNotice } from './inbox.ts';
import { brief } from './runs.ts';
import { insertComment, type CommentRow } from './thread.ts';

export type MentionRow = typeof mentionRuns.$inferSelect;
type MentionReport = z.output<(typeof toDocket)['mention']['input']>;

export async function askCompanion(
  ctx: Ctx,
  a: {
    issue: IssueRow;
    board: BoardRow;
    comment: CommentRow;
    root: string;
    agent: string;
    companion: string;
    by: string;
  },
): Promise<MentionRow> {
  const row: MentionRow = {
    id: newId(),
    issue: a.issue.id,
    comment: a.comment.id,
    root: a.root,
    agent: a.agent,
    companion: a.companion,
    by: a.by,
    state: 'queued',
    thread: '',
    reason: '',
    reply: '',
    asked: ctx.now(),
    ended: 0,
  };
  ctx.db.insert(mentionRuns).values(row).run();
  log(ctx, a.issue.id, 'asked_companion', `person:${a.by}`, '', '', a.companion || a.agent);
  await ctx.jobs.dispatch({
    call: 'runMention',
    agent: a.agent,
    issue: a.issue.id,
    input: {
      mentionId: row.id,
      ...(a.companion ? { companion: a.companion } : {}),
      root: a.root,
      issue: brief(ctx, a.issue, a.board),
      comment: {
        id: a.comment.id,
        body: a.comment.body,
        by: { kind: 'person', email: a.by },
        byName: actorName(ctx, { kind: 'person', email: a.by }),
      },
    },
  });
  return row;
}

// The last run the person asked in this thread: a reply there (with no mention) goes on with the same companion.
export function lastAskedIn(ctx: Ctx, issue: string, root: string, by: string): MentionRow | undefined {
  return ctx.db
    .select()
    .from(mentionRuns)
    .where(and(eq(mentionRuns.issue, issue), eq(mentionRuns.root, root), eq(mentionRuns.by, by)))
    .orderBy(desc(mentionRuns.asked))
    .get();
}

// The agent's report of a mention run it was dispatched.
export async function mentionReport(ctx: Ctx, agent: string, input: MentionReport): Promise<void> {
  const run = ctx.db.select().from(mentionRuns).where(eq(mentionRuns.id, input.mentionId)).get();
  if (!run || run.agent !== agent) throw new DocketError(`No mention run ${input.mentionId} of ${agent}.`, 404);
  if (run.state === 'answered' || run.state === 'failed') return; // a report sent again
  const issue = ctx.db.select().from(issues).where(eq(issues.id, run.issue)).get();
  const board = issue ? ctx.db.select().from(boards).where(eq(boards.id, issue.board)).get() : undefined;
  const actor = run.companion
    ? { kind: 'agent' as const, agent, companion: run.companion }
    : { kind: 'agent' as const, agent };
  if (input.state === 'started') {
    ctx.db
      .update(mentionRuns)
      .set({ state: 'started', thread: input.thread ?? '' })
      .where(eq(mentionRuns.id, run.id))
      .run();
    return;
  }
  const now = ctx.now();
  if (input.state === 'answered') {
    const reply = ctx.db
      .select()
      .from(comments)
      .where(eq(comments.issue, run.issue))
      .all()
      .filter((c) => c.created >= run.asked && (c.parent === run.root || c.id === run.root))
      .filter(
        (c) => c.author.kind === 'agent' && c.author.agent === agent && (c.author.companion ?? '') === run.companion,
      )
      .sort((a, b) => b.created - a.created)[0];
    ctx.db
      .update(mentionRuns)
      .set({ state: 'answered', ended: now, reply: reply?.id ?? '', ...(input.thread ? { thread: input.thread } : {}) })
      .where(eq(mentionRuns.id, run.id))
      .run();
    if (issue && board)
      await addNotice(ctx, { person: run.by, board, issue, kind: 'reply', by: actor, comment: reply?.id ?? '' });
    return;
  }
  const why = (input.reason ?? 'the chat ended without an answer').slice(0, 300);
  ctx.db.update(mentionRuns).set({ state: 'failed', ended: now, reason: why }).where(eq(mentionRuns.id, run.id)).run();
  if (issue && board && !issue.archived) {
    const said = insertComment(ctx, issue, actor, `_I could not answer: ${why}._`, run.root);
    await addNotice(ctx, { person: run.by, board, issue, kind: 'reply', by: actor, comment: said.id });
  }
}

export function mentionsOf(ctx: Ctx, issue: string) {
  return ctx.db
    .select()
    .from(mentionRuns)
    .where(eq(mentionRuns.issue, issue))
    .all()
    .sort((a, b) => a.asked - b.asked)
    .map((m) => ({
      id: m.id,
      agent: m.agent,
      companion: m.companion,
      comment: m.comment,
      state: m.state,
      thread: m.thread,
      reason: m.reason,
      asked: m.asked,
      ended: m.ended,
    }));
}
