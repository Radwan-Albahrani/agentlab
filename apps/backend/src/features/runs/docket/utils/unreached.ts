// A call to an agent that gave up (every try failed, or the agent refused it for good): what it meant shows on its run,
// so nothing waits on it unseen; a retry from the hub puts it back as it was before.
import { ownerOf } from '../../../../docket/access.ts';
import { DocketError, type Ctx } from '../../../../entry/docket/ctx.ts';
import { issueById } from '../../../../docket/db/rows.ts';
import { log } from '../../../../docket/history.ts';
import { addNotice } from '../../../../docket/inbox.ts';
import type { DispatchData } from '../../../../docket/jobs/defs.ts';
import { isRunning } from './current.ts';
import { boardRow } from './follow.ts';
import { requestRefused, requestRetried } from './requests.ts';

export type RunCall = Exclude<DispatchData, { call: 'runMention' }>;

// The last try failed. Nothing is written to the run: its request is refused, and the card shows it (a queued run waits
// for its agent, a stop is stuck, an answer is asked again).
export async function unreached(ctx: Ctx, d: RunCall, reason: string): Promise<void> {
  const issue = issueById(ctx.db, d.issue);
  const why = reason.slice(0, 300);
  switch (d.call) {
    case 'startRun': {
      if (requestRefused(ctx, d, why)) log(ctx, d.issue, 'unreached', 'pipeline', '', '', `Couldn’t start: ${why}`);
      return;
    }
    case 'decide': {
      if (!requestRefused(ctx, d, why)) return;
      const run = ctx.runs.run(d.input.runId);
      log(ctx, d.issue, 'unreached', 'pipeline', '', '', `Your answer didn’t get through (${why}): answer again.`);
      const owner = ownerOf(ctx, d.agent);
      if (issue && owner && isRunning(run) && run.ask) {
        await addNotice(ctx, { person: owner, board: boardRow(ctx, issue.board), issue, kind: 'ask', by: 'pipeline' });
      }
      return;
    }
    case 'stopRun': {
      // its chats were never asked to stop: they show stuck, as still running
      const stuck = `the stop did not reach ${d.agent}: ${why}`;
      if (requestRefused(ctx, d, stuck)) log(ctx, d.issue, 'halt', 'pipeline', 'requesting', 'stuck', stuck);
      return;
    }
    case 'steer':
      requestRefused(ctx, d, why);
      log(ctx, d.issue, 'unreached', 'pipeline', '', '', `Your comment didn’t get through (${why}).`);
      return;
  }
}

// A failed call is tried again from the hub: its request goes back in line, and the card stops showing it refused.
export function retrying(ctx: Ctx, d: RunCall): void {
  if (d.call === 'startRun') {
    const latest = ctx.runs.idsOf(d.issue, 1)[0];
    if (latest !== d.input.runId && ctx.runs.request(d.request ?? '')?.state === 'refused') {
      throw new DocketError('The issue moved on since: start it again instead.', 409);
    }
  }
  requestRetried(ctx, d);
}
