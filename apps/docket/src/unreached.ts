// A call to an agent that gave up (every try failed, or the agent refused it for good): what it meant shows on its
// issue, so nothing waits on it unseen; a retry from the hub puts it back as it was before.
import { RUNNING } from '@agentlab/docket';
import { eq } from 'drizzle-orm';
import { ownerOf } from './access.ts';
import { DocketError, type Ctx } from './ctx.ts';
import { issues, mentionRuns, runs } from './db/schema.ts';
import { log } from './history.ts';
import { addNotice } from './inbox.ts';
import type { DispatchData } from './jobs/defs.ts';
import { mentionReport } from './mentions.ts';
import { boardRow, nextWaiting } from './runs.ts';

function runById(ctx: Ctx, id: string) {
  return ctx.db.select().from(runs).where(eq(runs.id, id)).get();
}

export async function unreached(ctx: Ctx, d: DispatchData, reason: string): Promise<void> {
  const issue = ctx.db.select().from(issues).where(eq(issues.id, d.issue)).get();
  const why = reason.slice(0, 300);
  switch (d.call) {
    case 'startRun': {
      const run = runById(ctx, d.input.runId);
      if (run?.stage !== 'queued') return; // the agent took it after all
      const detail = `${d.agent} did not take it: ${why}`;
      ctx.db
        .update(runs)
        .set({ stage: 'failed', detail, ask: null, updated: ctx.now() })
        .where(eq(runs.id, run.id))
        .run();
      log(ctx, d.issue, 'stage', 'pipeline', 'queued', 'failed', detail);
      if (issue) await nextWaiting(ctx, d.agent, boardRow(ctx, issue.board));
      return;
    }
    case 'decide': {
      const run = runById(ctx, d.input.runId);
      if (!run || !RUNNING.includes(run.stage) || run.ask) return;
      const text = `Your answer did not reach ${d.agent} (${why}): answer again.`;
      ctx.db
        .update(runs)
        .set({ ask: { kind: d.input.ask, text, at: ctx.now() }, updated: ctx.now() })
        .where(eq(runs.id, run.id))
        .run();
      log(ctx, d.issue, 'unreached', 'pipeline', '', '', text);
      const owner = ownerOf(ctx, d.agent);
      if (issue && owner)
        await addNotice(ctx, { person: owner, board: boardRow(ctx, issue.board), issue, kind: 'ask', by: 'pipeline' });
      return;
    }
    case 'runMention':
      await mentionReport(ctx, d.agent, {
        mentionId: d.input.mentionId,
        state: 'failed',
        reason: `${d.agent} did not take it: ${why}`,
      });
      return;
    case 'stopRun':
      log(
        ctx,
        d.issue,
        'unreached',
        'pipeline',
        '',
        '',
        `The stop did not reach ${d.agent} (${why}): it may still work.`,
      );
      return;
    case 'steer':
      log(ctx, d.issue, 'unreached', 'pipeline', '', '', `Your comment did not reach the run (${why}).`);
      return;
  }
}

// A failed call is tried again from the hub: the issue goes back to waiting on it.
export function retrying(ctx: Ctx, d: DispatchData): void {
  switch (d.call) {
    case 'startRun': {
      const run = runById(ctx, d.input.runId);
      const issue = ctx.db.select().from(issues).where(eq(issues.id, d.issue)).get();
      if (run?.stage !== 'failed') return;
      if (issue?.run !== run.id) throw new DocketError('The issue moved on since: start it again instead.', 409);
      ctx.db.update(runs).set({ stage: 'queued', detail: '', updated: ctx.now() }).where(eq(runs.id, run.id)).run();
      log(ctx, d.issue, 'stage', 'pipeline', 'failed', 'queued', 'tried again');
      return;
    }
    case 'decide': {
      const run = runById(ctx, d.input.runId);
      if (run?.ask?.kind === d.input.ask) {
        ctx.db.update(runs).set({ ask: null, updated: ctx.now() }).where(eq(runs.id, run.id)).run();
      }
      return;
    }
    case 'runMention': {
      const row = ctx.db.select().from(mentionRuns).where(eq(mentionRuns.id, d.input.mentionId)).get();
      if (row?.state === 'failed') {
        ctx.db
          .update(mentionRuns)
          .set({ state: 'queued', reason: '', ended: 0 })
          .where(eq(mentionRuns.id, row.id))
          .run();
      }
      return;
    }
    case 'stopRun':
    case 'steer':
      return;
  }
}
