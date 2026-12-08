// Where a run of an issue can go back to: the chat an earlier run (or this one, before it was queued again) holds its
// plan in, while T3 still has it. A run goes back to it, never to a new chat that must plan again.
import { desc } from 'drizzle-orm';
import { Effect } from 'effect';
import type { Resumable } from '@agentlab/core/docket-model';
import { runs } from '../../db/index.ts';
import {
  approvedIn,
  branchOf,
  factsFrom,
  isOver,
  resumeTo,
  type Dispatch,
  type Earlier,
  type Facts,
} from '../pipeline.ts';
import type { T3Unreachable } from './errors.ts';
import { Deps, T3 } from './services.ts';

export function earlier(
  runId: string,
  dispatch: Dispatch,
): Effect.Effect<Earlier | undefined, T3Unreachable, Deps | T3> {
  return Effect.gen(function* earlier() {
    const d = yield* Deps;
    const t3 = yield* T3;
    const rows = d.db
      .select({ runId: runs.runId, dispatch: runs.dispatch, facts: runs.facts, stage: runs.stage })
      .from(runs)
      .orderBy(desc(runs.updatedMs))
      .all();
    for (const r of rows) {
      if (!sameIssue(r.runId, r.dispatch as Dispatch, runId, dispatch)) continue;
      if (r.stage === 'merged' || (r.runId !== runId && !isOver(r.stage as never))) continue;
      const facts = factsFrom(r.facts as Partial<Facts>);
      const thread = facts.plan.length ? facts.planThread || facts.thread : '';
      if (!thread || facts.ended === 'plan declined') continue;
      const turn = yield* t3.turn(thread);
      if (turn.state === 'none' || turn.gone) continue;
      const branch = facts.branch || branchOf(r.dispatch as Dispatch); // the branch its chat's worktree is on
      return { thread, facts: { ...facts, branch }, approved: approvedIn(facts) };
    }
    return undefined;
  });
}

// Whether a stored run is of the dispatched issue: Docket names the issue's runs, since its identifier changes when
// Linear renames it or it moves board; a Docket from before that is matched by identifier.
function sameIssue(storedRun: string, stored: Dispatch, runId: string, dispatch: Dispatch): boolean {
  if (storedRun === runId) return true;
  if (dispatch.issue.id) return dispatch.earlier.includes(storedRun);
  return stored.issue.identifier === dispatch.issue.identifier && stored.issue.board.id === dispatch.issue.board.id;
}

const RESUMABLE = { plan: 'plan', work: 'approved', review: 'review' } as const;

// What an over run's issue can be taken back to, if T3 still has the chat of its plan.
export function resumableOf(
  runId: string,
  dispatch: Dispatch,
  facts?: Facts,
): Effect.Effect<Resumable, T3Unreachable, Deps | T3> {
  return Effect.map(earlier(runId, dispatch), (back) => {
    if (!back) return '';
    const now = facts && back.thread === (facts.planThread || facts.thread) ? { ...back, facts } : back;
    return RESUMABLE[resumeTo({ ...now, approved: approvedIn(now.facts) })];
  });
}
