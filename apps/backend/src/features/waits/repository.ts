// runs.db's waits rows: reads and writes only.
import { and, eq, gt, inArray, min } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { RunsDatabase } from '../../accounts/utils/db.ts';
import { waits, type Wait, type WaitState } from './schema.ts';

export type NewWait = typeof waits.$inferInsert;

export class WaitsRepository extends Context.Service<
  WaitsRepository,
  {
    readonly get: (t3RunId: string) => Effect.Effect<Wait | undefined>;
    readonly some: (t3RunIds: readonly string[]) => Effect.Effect<Map<string, Wait>>;
    readonly waiting: () => Effect.Effect<Wait[]>;
    // a new wait; one already kept for that run stays as it is
    readonly add: (wait: NewWait) => Effect.Effect<void>;
    readonly settle: (t3RunId: string, state: WaitState, atMs: number) => Effect.Effect<void>;
    readonly dueAt: (t3RunId: string, dueMs: number, atMs: number) => Effect.Effect<void>;
    // the soonest due of the waits still waiting after `nowMs`
    readonly nextDue: (nowMs: number) => Effect.Effect<number | undefined>;
  }
>()('agentlab/waits/WaitsRepository', {
  make: Effect.gen(function* make() {
    const db = yield* RunsDatabase;
    return {
      get: (t3RunId) => Effect.sync(() => db.select().from(waits).where(eq(waits.t3RunId, t3RunId)).get()),
      some: (t3RunIds) =>
        Effect.sync(
          () =>
            new Map(
              db
                .select()
                .from(waits)
                .where(inArray(waits.t3RunId, [...t3RunIds]))
                .all()
                .map((w) => [w.t3RunId, w]),
            ),
        ),
      waiting: () => Effect.sync(() => db.select().from(waits).where(eq(waits.state, 'waiting')).all()),
      add: (wait) => Effect.sync(() => db.insert(waits).values(wait).onConflictDoNothing().run()),
      settle: (t3RunId, state, atMs) =>
        Effect.sync(() => db.update(waits).set({ state, updatedMs: atMs }).where(eq(waits.t3RunId, t3RunId)).run()),
      dueAt: (t3RunId, dueMs, atMs) =>
        Effect.sync(() => db.update(waits).set({ dueMs, updatedMs: atMs }).where(eq(waits.t3RunId, t3RunId)).run()),
      nextDue: (nowMs) =>
        Effect.sync(
          () =>
            db
              .select({ due: min(waits.dueMs) })
              .from(waits)
              .where(and(eq(waits.state, 'waiting'), gt(waits.dueMs, nowMs)))
              .get()?.due ?? undefined,
        ),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
