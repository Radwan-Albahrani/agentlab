// Where a run of an issue can go back to: the chat an earlier run (or this one, before it was queued again) holds its
// plan in, while T3 still has it. A run goes back to it, never to a new chat that must plan again.
import { desc } from 'drizzle-orm';
import { Effect } from 'effect';
import type { Resumable } from '@agentlab/docket';
import { runs } from '../../db/index.ts';
import { approvedIn, factsFrom, isOver, resumeTo, type Dispatch, type Earlier, type Facts } from '../pipeline.ts';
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
      .orderBy(desc(runs.updated))
      .all();
    for (const r of rows) {
      const issue = (r.dispatch as Dispatch).issue;
      const same = issue.identifier === dispatch.issue.identifier && issue.board.id === dispatch.issue.board.id;
      if (!same || r.stage === 'merged' || (r.runId !== runId && !isOver(r.stage as never))) continue;
      const facts = factsFrom(r.facts as Partial<Facts>);
      const thread = facts.plan.length ? facts.planThread || facts.thread : '';
      if (!thread || facts.ended === 'plan declined') continue;
      const turn = yield* t3.turn(thread);
      if (turn.state === 'none' || turn.gone) continue;
      return { thread, facts, approved: approvedIn(facts) };
    }
    return undefined;
  });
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
