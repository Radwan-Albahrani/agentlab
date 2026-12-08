// An issue's current run: its newest, as a card shows it. One that is over while its issue sits in Backlog or Ready is
// not current: it was moved back to be run again.
import { RUNNING } from '@agentlab/core/docket-model';
import type { IssueRow } from '../../../../docket/access.ts';
import type { Ctx } from '../../../../entry/docket/ctx.ts';
import { statusById, statusLookup, type StatusOf } from '../../../boards/index.ts';
import type { RunRow } from './rows.ts';

export function isRunning(run: RunRow | undefined): run is RunRow {
  return run !== undefined && RUNNING.includes(run.stage);
}

function movedBack(statusOf: StatusOf, issue: Pick<IssueRow, 'board' | 'status'>, run: RunRow): boolean {
  if (isRunning(run)) return false;
  const role = statusOf(issue.board, issue.status)?.role;
  return role === 'ready' || role === 'backlog';
}

export function runOf(ctx: Ctx, issue: IssueRow): RunRow | undefined {
  const run = ctx.runs.latest([issue.id]).get(issue.id);
  return run && !movedBack((board, id) => statusById(ctx, board, id), issue, run) ? run : undefined;
}

// runOf for many issues at once, by issue id.
export function runsOf(ctx: Ctx, list: IssueRow[]): Map<string, RunRow> {
  const latest = ctx.runs.latest(list.map((i) => i.id));
  const statusOf = statusLookup(ctx, [...new Set(list.map((i) => i.board))]);
  const out = new Map<string, RunRow>();
  for (const i of list) {
    const run = latest.get(i.id);
    if (run && !movedBack(statusOf, i, run)) out.set(i.id, run);
  }
  return out;
}
