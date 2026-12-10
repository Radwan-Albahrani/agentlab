// What happens to a request after it is made: its dispatch job's tries (sent, missed, refused for good), and what the
// agent's reports show of it (done).
import { RUNNING } from '@agentlab/core/docket-model';
import type { Ctx } from '@/entry/docket/ctx.ts';
import type { DispatchData } from '@/core/utils/docket-jobs.ts';
import type { RequestRow } from '@/features/runs/view.repository.ts';
import type { RunRow } from './rows.ts';

// Who asked, as the request names it: a person, or the board's own rules (a slot freed, a move, an archive).
export function causeOf(by: string): RequestRow['cause'] {
  return by.startsWith('person:') ? 'person' : 'board';
}

const open = (r: RequestRow): boolean => r.state === 'queued' || r.state === 'sent';

// The stop of a run its issue was taken off the agent for, which waits for the agent's owner's yes.
export function waitingStop(ctx: Ctx, runId: string): RequestRow | undefined {
  return ctx.runs
    .pending(runId)
    .findLast((r) => r.kind === 'stop' && r.state === 'queued' && r.payload.waitsOwner === true);
}

// The agent has the call.
export function requestSent(ctx: Ctx, d: DispatchData): void {
  const request = d.call === 'runMention' || !d.request ? undefined : ctx.runs.request(d.request);
  if (request?.state !== 'queued') return;
  // a steer shows in no report: it is done as it is sent
  ctx.runs.update(request.id, { state: request.kind === 'steer' ? 'done' : 'sent', why: '', sentMs: ctx.now() });
}

// A try did not get through, and the call is tried again: why, for the card of a run its agent has not got.
export function requestMissed(ctx: Ctx, d: DispatchData, why: string): void {
  const request = d.call === 'runMention' || !d.request ? undefined : ctx.runs.request(d.request);
  if (request?.state === 'queued') ctx.runs.update(request.id, { why });
}

// The call gave up: every try failed, or its agent refused it for good.
export function requestRefused(ctx: Ctx, d: DispatchData, why: string): RequestRow | undefined {
  const request = d.call === 'runMention' || !d.request ? undefined : ctx.runs.request(d.request);
  if (!request || !open(request)) return undefined;
  ctx.runs.update(request.id, { state: 'refused', why });
  return { ...request, state: 'refused', why };
}

// The hub tried a refused call again: the same request goes back in line, as its job does.
export function requestRetried(ctx: Ctx, d: DispatchData): RequestRow | undefined {
  const request = d.call === 'runMention' || !d.request ? undefined : ctx.runs.request(d.request);
  if (request?.state !== 'refused') return undefined;
  ctx.runs.update(request.id, { state: 'queued', why: '' });
  return request;
}

// A report was taken: what the agent shows it did of the run's open requests is done. A stop is done once the run is
// over; a start or resume once it is not; an answer once the run no longer asks what it answered.
export function settle(ctx: Ctx, before: RunRow, after: RunRow): void {
  const over = !RUNNING.includes(after.stage) && after.stage !== 'stopping';
  for (const r of ctx.runs.pending(after.id)) {
    if (!open(r)) continue;
    if (r.kind === 'stop' && r.payload.waitsOwner && over) {
      ctx.runs.update(r.id, { state: 'refused', why: 'the run ended' }); // nothing left to stop
      continue;
    }
    const answered =
      r.kind === 'decide' &&
      (after.stage !== before.stage || after.ask?.kind !== r.payload.ask || after.ask?.text !== r.payload.askText);
    const taken =
      (r.kind === 'stop' && !r.payload.waitsOwner && over) ||
      ((r.kind === 'start' || r.kind === 'resume') && RUNNING.includes(after.stage)) ||
      answered;
    if (taken) ctx.runs.update(r.id, { state: 'done' });
  }
}
