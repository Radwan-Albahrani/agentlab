// The runs' rules as the parts that are not on Effect yet call them: each is the service's method, run by the runner the
// legacy context carries (`ctx.run`). Goes away with the last caller that works through a Ctx.
import type { Effect } from 'effect';
import type { StatusOf } from '@/features/boards/index.ts';
import type { IssueRow, PendingStart } from '@/features/issues/index.ts';
import type { RunsApprovalService } from '@/features/runs/approval.service.ts';
import type { RunsAskService } from '@/features/runs/ask.service.ts';
import type { RunsBlockersService } from '@/features/runs/blockers.service.ts';
import type { RunsCallService } from '@/features/runs/call.service.ts';
import type { RunsCardService } from '@/features/runs/card.service.ts';
import type { RunsCurrentService } from '@/features/runs/current.service.ts';
import type { RunsReportService } from '@/features/runs/report.service.ts';
import type { RunsRequestsService } from '@/features/runs/requests.service.ts';
import type { RunsStuckService } from '@/features/runs/stuck.service.ts';
import type { RunCall } from './unreached.ts';
import type { Report } from './report.ts';

export interface RunsServices {
  ask: RunsAskService['Service'];
  approval: RunsApprovalService['Service'];
  blockers: RunsBlockersService['Service'];
  call: RunsCallService['Service'];
  card: RunsCardService['Service'];
  current: RunsCurrentService['Service'];
  report: RunsReportService['Service'];
  requests: RunsRequestsService['Service'];
  stuck: RunsStuckService['Service'];
}

// What the legacy context carries: the runs' services, and each Effect run as a plain call or a promise (a refusal
// thrown as the DocketError it always was).
export interface RunsCtx {
  run: {
    sync: <A>(use: (s: RunsServices) => Effect.Effect<A, unknown>) => A;
    promise: <A>(use: (s: RunsServices) => Effect.Effect<A, unknown>) => Promise<A>;
  };
}

export const runOf = (ctx: RunsCtx, issue: IssueRow) => ctx.run.sync((s) => s.current.runOf(issue));

export const closed = (ctx: RunsCtx, issue: Pick<IssueRow, 'board' | 'status'>, statusOf?: StatusOf) =>
  ctx.run.sync((s) => s.blockers.closed(issue, statusOf));

export const waitingOn = (ctx: RunsCtx, issueId: string) => ctx.run.sync((s) => s.blockers.waitingOn(issueId));

export const startWhy = (ctx: RunsCtx, about: NonNullable<PendingStart['about']>) =>
  ctx.run.sync((s) => s.approval.startWhy(about));

export const resumesOf = (ctx: RunsCtx, agents: string[]) => ctx.run.sync((s) => s.ask.resumesOf(agents));

export const report = (ctx: RunsCtx, agent: string, input: Report) =>
  ctx.run.promise((s) => s.report.report(agent, input));

export const unreached = (ctx: RunsCtx, d: RunCall, reason: string) =>
  ctx.run.promise((s) => s.call.unreached(d, reason));

export const retrying = (ctx: RunsCtx, d: RunCall): void => {
  ctx.run.sync((s) => s.call.retrying(d));
};
