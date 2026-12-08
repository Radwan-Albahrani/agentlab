// A queued run nothing holds turns stuck with time alone (QUEUED_STUCK_MS), when no row changes. So each change of a
// run that leaves it queued gets a run-stuck job for the time it would turn stuck, and that job, if it still is,
// writes the change the hub follows.
import { ChangesFeed, record } from '@agentlab/platform/changes';
import { stuckAt, stuckQueued } from '@agentlab/core/docket-model';
import { eq } from 'drizzle-orm';
import { Data, Effect, PubSub } from 'effect';
import { useLogger, withLogger } from 'evlog/effect';
import type { Ctx } from './ctx.ts';
import { runs } from './db/schema.ts';

export class QueueUnreachable extends Data.TaggedError('QueueUnreachable')<{ why: string; message: string }> {
  static of(error: unknown) {
    const why = `the run-stuck job was not queued: ${error instanceof Error ? error.message : String(error)}`;
    return new QueueUnreachable({ why, message: why });
  }
}

const runOf = (ctx: Ctx, runId: string) => ctx.db.select().from(runs).where(eq(runs.id, runId)).get();

// The run's run-stuck job, when it is queued and would turn stuck later.
export function scheduleStuck(ctx: Ctx, runId: string): Effect.Effect<void, QueueUnreachable> {
  return Effect.suspend(() => {
    const at = stuckAt(runOf(ctx, runId));
    if (at === null || at <= ctx.now()) return Effect.void;
    return Effect.tryPromise({ try: () => ctx.jobs.runStuck(runId, at), catch: (e) => QueueUnreachable.of(e) });
  });
}

// At start: the runs queued before it, which no change will bring to followRuns.
export function scheduleQueued(ctx: Ctx): Effect.Effect<void, QueueUnreachable> {
  const queued = ctx.db.select({ id: runs.id }).from(runs).where(eq(runs.stage, 'queued')).all();
  return Effect.forEach(queued, (r) => scheduleStuck(ctx, r.id), { discard: true });
}

// The run-stuck job: the run turned stuck, so it changed.
export function stuckRan(ctx: Ctx, runId: string): void {
  if (stuckQueued(runOf(ctx, runId), ctx.now())) record(ctx.db.$client, 'run', runId);
}

// Follows the feed's run changes for as long as the service runs; a job that could not be queued is logged as its own
// wide event, and the next change of that run tries again.
export function followRuns(ctx: Ctx): Effect.Effect<never, never, ChangesFeed> {
  const one = (runId: string) =>
    Effect.gen(function* schedule() {
      const log = yield* useLogger();
      log.set({ run: { id: runId } });
      yield* scheduleStuck(ctx, runId).pipe(
        Effect.catchTag('QueueUnreachable', (e) =>
          Effect.sync(() => {
            log.error(e, { run: { why: e.why } });
          }),
        ),
      );
    }).pipe(withLogger('docket.run-stuck', { emit: 'onError' }));
  return Effect.scoped(
    Effect.gen(function* follow() {
      const feed = yield* ChangesFeed;
      const live = yield* feed.subscribe;
      return yield* Effect.forever(
        Effect.flatMap(PubSub.take(live), (e) => (e.topic === 'run' ? one(e.id) : Effect.void)),
      );
    }),
  );
}
