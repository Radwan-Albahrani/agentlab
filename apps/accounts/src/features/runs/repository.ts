// runs.db's runs and effects rows: reads and writes only.
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { RunsDatabase } from '../../utils/db.ts';
import type { Lane } from './utils/owed.ts';
import { effects, runs } from './schema.ts';

export type RunRow = typeof runs.$inferSelect;
export type NewRun = typeof runs.$inferInsert;
export type EffectRow = typeof effects.$inferSelect;
export type NewEffect = Omit<typeof effects.$inferInsert, 'id'>;
// what the scans over all runs read of each
export type RunSummary = Pick<RunRow, 'runId' | 'dispatch' | 'facts' | 'stage'>;

export class RunsRepository extends Context.Service<
  RunsRepository,
  {
    readonly row: (runId: string) => Effect.Effect<RunRow | undefined>;
    // every run, the newest first
    readonly recent: () => Effect.Effect<RunSummary[]>;
    readonly insert: (run: NewRun) => Effect.Effect<void>;
    readonly save: (runId: string, columns: Partial<NewRun>) => Effect.Effect<void>;
    // the run as saved with its new move and the effects it owes, in one transaction
    readonly commit: (runId: string, columns: Partial<NewRun>, owed: readonly NewEffect[]) => Effect.Effect<void>;
    // a run queued again: its record as saved and what its old attempt still owed a chat or GitHub dropped, in one
    readonly requeue: (runId: string, columns: Partial<NewRun>) => Effect.Effect<void>;
    // the next pending effect of the lane, in order
    readonly nextOwed: (runId: string, lane: Lane) => Effect.Effect<EffectRow | undefined>;
    readonly putOwed: (id: number, change: Partial<EffectRow>) => Effect.Effect<void>;
    // effects held after their tries ran out are pending again
    readonly releaseHeld: (runId: string) => Effect.Effect<void>;
    readonly pendingLanes: () => Effect.Effect<{ runId: string; lane: Lane }[]>;
    readonly stages: () => Effect.Effect<{ runId: string; stage: string }[]>;
  }
>()('agentlab/runs/RunsRepository', {
  make: Effect.gen(function* make() {
    const db = yield* RunsDatabase;
    const dropOwed = (tx: Pick<typeof db, 'update'>, runId: string) =>
      tx
        .update(effects)
        .set({ state: 'dropped' })
        .where(
          and(
            eq(effects.runId, runId),
            inArray(effects.state, ['pending', 'held']),
            inArray(effects.lane, ['t3', 'gh']),
          ),
        )
        .run();
    return {
      row: (runId) => Effect.sync(() => db.select().from(runs).where(eq(runs.runId, runId)).get()),
      recent: () =>
        Effect.sync(() =>
          db
            .select({ runId: runs.runId, dispatch: runs.dispatch, facts: runs.facts, stage: runs.stage })
            .from(runs)
            .orderBy(desc(runs.updatedMs))
            .all(),
        ),
      insert: (run) => Effect.sync(() => void db.insert(runs).values(run).run()),
      save: (runId, columns) => Effect.sync(() => void db.update(runs).set(columns).where(eq(runs.runId, runId)).run()),
      commit: (runId, columns, owed) =>
        Effect.sync(() => {
          db.transaction((tx) => {
            tx.update(runs).set(columns).where(eq(runs.runId, runId)).run();
            for (const e of owed) tx.insert(effects).values(e).onConflictDoNothing().run();
          });
        }),
      requeue: (runId, columns) =>
        Effect.sync(() => {
          db.transaction((tx) => {
            tx.update(runs).set(columns).where(eq(runs.runId, runId)).run();
            dropOwed(tx, runId);
          });
        }),
      nextOwed: (runId, lane) =>
        Effect.sync(() =>
          db
            .select()
            .from(effects)
            .where(and(eq(effects.runId, runId), eq(effects.lane, lane), eq(effects.state, 'pending')))
            .orderBy(asc(effects.id))
            .limit(1)
            .get(),
        ),
      putOwed: (id, change) => Effect.sync(() => void db.update(effects).set(change).where(eq(effects.id, id)).run()),
      releaseHeld: (runId) =>
        Effect.sync(
          () =>
            void db
              .update(effects)
              .set({ state: 'pending', tries: 0, due: 0 })
              .where(and(eq(effects.runId, runId), eq(effects.state, 'held')))
              .run(),
        ),
      pendingLanes: () =>
        Effect.sync(() =>
          db
            .select({ runId: effects.runId, lane: effects.lane })
            .from(effects)
            .where(eq(effects.state, 'pending'))
            .groupBy(effects.runId, effects.lane)
            .all(),
        ),
      stages: () => Effect.sync(() => db.select({ runId: runs.runId, stage: runs.stage }).from(runs).all()),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
