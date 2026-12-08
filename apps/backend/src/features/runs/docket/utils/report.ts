// A report from the agent that runs a run: the one writer of run_view's execution columns. The stage moves only along
// the stages, the issue follows, and what Docket asked of the run is done once the report shows it taken.
import { canHalt, canMove, RESUME_TO_OF, RUNNING, type Stage } from '@agentlab/core/docket-model';
import type { toDocket } from '@agentlab/core/docket-link';
import type { z } from 'zod';
import { ownerOf } from '../../../../docket/access.ts';
import { DocketError, type Ctx } from '../../../../entry/docket/ctx.ts';
import type { RunHalt } from '../../../../docket/db/schema.ts';
import { log } from '../../../../docket/history.ts';
import { addNotice } from '../../../../docket/inbox.ts';
import { runOf } from './current.ts';
import { boardRow, follow, fresh } from './follow.ts';
import { nextWaiting, pickUp, released } from './pipeline.ts';
import { settle } from './requests.ts';
import type { RunRow } from './rows.ts';

// a report as `report` takes it: its `at` already in Docket's epoch ms (the link handler converts the agent's seconds)
type Report = z.output<(typeof toDocket)['report']['input']>;

// A stopping, stopped or failed run's chats after a report: they move only along HALTS, and a report older than the
// halt kept (reports are jobs, so they may come out of order) leaves it as it is.
function haltAfter(run: RunRow, input: Report): RunHalt | null {
  if (input.stage !== 'stopping' && input.stage !== 'stopped' && input.stage !== 'failed') return null;
  const goesOn = run.stage === input.stage || (run.stage === 'stopping' && input.stage === 'stopped');
  const kept = goesOn ? run.halt : null;
  if (input.stage === 'stopped' && input.halt?.state !== 'halted' && run.stage !== 'stopped') {
    throw new DocketError('A run is stopped only once its chats were seen settled.', 409);
  }
  if (!input.halt) return kept;
  if (kept && kept.at > input.atMs) return kept;
  if (!canHalt(kept?.state ?? null, input.halt.state)) {
    throw new DocketError(`A run's chats can’t go from ${kept?.state ?? 'none'} to ${input.halt.state}.`, 409);
  }
  return { state: input.halt.state, why: input.halt.why, at: input.atMs };
}

// Where a stopped or failed run can be taken back to, as the report says it (an agent from before says only what its
// issue can be resumed to).
function resumeToOf(input: Report): Partial<Pick<RunRow, 'resumeTo'>> {
  if (input.resumeTo !== undefined) return { resumeTo: input.resumeTo };
  return input.resumable !== undefined ? { resumeTo: RESUME_TO_OF[input.resumable] } : {};
}

// Its stop still going, said before the report that saw it settled (reports are jobs: they may come out of order); and
// a running stage said before the agent saw the stop asked here.
function late(ctx: Ctx, run: RunRow, stage: Stage): boolean {
  if (run.stage === 'stopped' && stage === 'stopping') return true;
  if (!RUNNING.includes(stage)) return false;
  const stopping = ctx.runs
    .pending(run.id)
    .some((r) => r.kind === 'stop' && !r.payload.waitsOwner && (r.state === 'queued' || r.state === 'sent'));
  return run.stage === 'stopping' || stopping;
}

export async function report(ctx: Ctx, agent: string, input: Report): Promise<void> {
  const run = ctx.runs.reported(input.runId);
  if (!run || run.agent !== agent) throw new DocketError(`No run ${input.runId} of ${agent}.`, 404);
  // the agent's outbox numbers its reports: one it sent again, or one a newer report overtook, changes nothing
  if (input.seq !== undefined && input.seq <= run.seq) return;
  const seq = input.seq ?? run.seq;
  if (late(ctx, run, input.stage)) {
    ctx.runs.save(run.id, { seq });
    return;
  }
  if (input.stage !== run.stage && !canMove(run.stage, input.stage)) {
    throw new DocketError(`A run can’t go from ${run.stage} to ${input.stage}.`, 409);
  }
  const issue = fresh(ctx, run.issue);
  const board = boardRow(ctx, issue.board);
  const over = !RUNNING.includes(input.stage);
  const ask = over ? null : input.ask ? { kind: input.ask.kind, text: input.ask.text, at: ctx.now() } : null;
  const halt = haltAfter(run, input);
  // on a running stage, a report that only sets or clears the wait leaves the rest (its detail, its ask) as it is
  const waitOnly = input.wait !== undefined && input.stage === run.stage && input.stage !== 'queued' && !over;
  // a running stage keeps the wait its chat's usage limit set until it is cleared or the stage moves on
  const keeps = input.stage !== 'queued' && input.stage === run.stage && !over;
  const wait = keeps && input.wait === undefined ? run.wait : (input.wait ?? null);
  // a run that reached its chat again is no longer something to resume; one that failed on the way keeps where it was
  const reached = RUNNING.includes(input.stage) && input.stage !== 'queued';
  ctx.runs.save(run.id, {
    stage: input.stage,
    detail: waitOnly ? run.detail : input.detail,
    ...(input.pr ? { pr: input.pr } : {}),
    ...(input.picked !== undefined ? { picked: input.picked } : {}),
    ask: waitOnly ? run.ask : ask,
    halt: waitOnly ? run.halt : halt,
    wait,
    ...(reached ? { resumeTo: '', stopCause: '', stopBy: '' } : {}),
    ...resumeToOf(input),
    ...(input.stopCause !== undefined ? { stopCause: input.stopCause, stopBy: input.stopBy ?? '' } : {}),
    ...(RUNNING.includes(input.stage) ? { dismissed: false } : {}),
    ...(input.stage === 'merge_ok' ? {} : { mergeAt: 0 }),
    seq,
    updated: ctx.now(),
  });
  const now = ctx.runs.reported(run.id) ?? run;
  settle(ctx, run, now);
  const by = `agent:${agent}`;
  if (input.stage !== run.stage) log(ctx, issue.id, 'stage', by, run.stage, input.stage, input.detail);
  // detail: what the agent saw in T3 (its refusal raw, which the hub words plainly)
  if (halt && halt.state !== run.halt?.state)
    log(ctx, issue.id, 'halt', by, run.halt?.state ?? '', halt.state, halt.why);
  if (runOf(ctx, issue)?.id === run.id) await follow(ctx, issue, board, input.stage, by);
  if (input.stage === 'merged') await released(ctx, issue.id);
  const owner = ownerOf(ctx, agent);
  if (ask && owner && (run.ask?.kind !== ask.kind || run.ask.text !== ask.text)) {
    log(ctx, issue.id, 'asked', by, '', '', `${ask.kind}: ${ask.text.slice(0, 300)}`);
    await addNotice(ctx, { person: owner, board, issue, kind: 'ask', by: { kind: 'agent', agent } });
  }
  if (over) await nextWaiting(ctx, agent, board);
  if (over) await pickUp(ctx, board.id);
}
