// Companions at work on Docket: a person's @mention of one of their own companions (or of their agent itself) runs it on
// their own agent, in that role, with the issue as context. Its chat gets the companion's tools through the MCP server
// and answers in the thread with the comment tool; the agent reports the run (started, answered, failed). The asker
// hears of the answer in their inbox, never in a chat app.
import type { toDocket } from '@agentlab/core/docket-link';
import { eq } from 'drizzle-orm';
import type { z } from 'zod';
import type { BoardRow, IssueRow } from '../../../access.ts';
import { DocketError, type Ctx } from '../../../ctx.ts';
import { boardById, issueById, newId } from '../../../db/rows.ts';
import { comments } from '../../../db/schema.ts';
import { actorName, log } from '../../../history.ts';
import { addNotice } from '../../../inbox.ts';
import type { DispatchData } from '../../../jobs/defs.ts';
import { insertComment, type CommentRow } from '../../../thread.ts';
import { brief } from '../../../utils/brief.ts';
import type { MentionRow } from '../repository.ts';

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
  ctx.mentions.insert(row);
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

// The agent's report of a mention run it was dispatched.
export async function mentionReport(ctx: Ctx, agent: string, input: MentionReport): Promise<void> {
  const run = ctx.mentions.get(input.mentionId);
  if (!run || run.agent !== agent) throw new DocketError(`No mention run ${input.mentionId} of ${agent}.`, 404);
  if (run.state === 'answered' || run.state === 'failed') return; // a report sent again
  const issue = issueById(ctx.db, run.issue);
  const board = issue ? boardById(ctx.db, issue.board) : undefined;
  const actor = run.companion
    ? { kind: 'agent' as const, agent, companion: run.companion }
    : { kind: 'agent' as const, agent };
  if (input.state === 'started') {
    ctx.mentions.save(run.id, { state: 'started', thread: input.thread ?? '' });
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
    ctx.mentions.save(run.id, {
      state: 'answered',
      ended: now,
      reply: reply?.id ?? '',
      ...(input.thread ? { thread: input.thread } : {}),
    });
    if (issue && board)
      await addNotice(ctx, { person: run.by, board, issue, kind: 'reply', by: actor, comment: reply?.id ?? '' });
    return;
  }
  const why = (input.reason ?? 'the chat ended without an answer').slice(0, 300);
  ctx.mentions.save(run.id, { state: 'failed', ended: now, reason: why });
  if (issue && board && !issue.archived) {
    const said = insertComment(ctx, issue, actor, `_I could not answer: ${why}._`, run.root);
    await addNotice(ctx, { person: run.by, board, issue, kind: 'reply', by: actor, comment: said.id });
  }
}

export function mentionsOf(ctx: Ctx, issue: string) {
  return ctx.mentions.ofIssue(issue).map((m) => ({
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

export type MentionCall = Extract<DispatchData, { call: 'runMention' }>;

// A mention's call gave up: the run failed, and its asker is told in the thread.
export async function mentionUnreached(ctx: Ctx, d: MentionCall, why: string): Promise<void> {
  await mentionReport(ctx, d.agent, { mentionId: d.input.mentionId, state: 'failed', reason: why });
}

// The hub tried a failed mention again: it goes back in line.
export function mentionRetrying(ctx: Ctx, d: MentionCall): void {
  const row = ctx.mentions.get(d.input.mentionId);
  if (row?.state === 'failed') ctx.mentions.save(row.id, { state: 'queued', reason: '', ended: 0 });
}
