// runs.db's waits rows: reads and writes only.
import { and, count, eq, gt, inArray, min, sql } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { waits, type Wait } from './schema.ts';

export type NewWait = typeof waits.$inferInsert;
type State = Wait['state'];

export class WaitsRepository extends Context.Service<
  WaitsRepository,
  {
    readonly get: (t3RunId: string) => Effect.Effect<Wait | undefined>;
    readonly some: (t3RunIds: readonly string[]) => Effect.Effect<Map<string, Wait>>;
    // the waits not over: waiting, or resetting (due, "continue" being said)
    readonly open: () => Effect.Effect<Wait[]>;
    // a new wait; one already kept for that run stays as it is
    readonly add: (wait: NewWait) => Effect.Effect<void>;
    // The only write of a wait's state, for utils/moves.ts: `next` (the machine's move) is given the state the wait is in,
    // and the state it returns is saved, in one transaction (undefined: no such wait). What `next` throws leaves it as it was.
    readonly changeState: (
      t3RunId: string,
      atMs: number,
      next: (state: State) => State,
    ) => Effect.Effect<State | undefined>;
    readonly dueAt: (t3RunId: string, dueMs: number, atMs: number) => Effect.Effect<void>;
    // the soonest due of the usage-limit waits still waiting after `nowMs`
    readonly nextDue: (nowMs: number) => Effect.Effect<number | undefined>;
    // how many of the chat's busy-model (or failed-setup) waits were continued since `sinceMs`
    readonly retried: (threadId: string, sinceMs: number, why?: 'retry' | 'setup') => Effect.Effect<number>;
    // those of these chats another part of agentlab drives and ends itself: a Docket run's, a mention's, a watch
    // check's, a QA kit's. `cut`: the chats a lost connection stopped, where only those that start their work over are
    // (a check, a QA kit); a Docket run and a mention wait for the "continue".
    readonly driven: (threads: readonly string[], cut?: boolean) => Effect.Effect<ReadonlySet<string>>;
    // whether a companion started the chat (it tells of its own failures)
    readonly ofCompanion: (thread: string) => Effect.Effect<boolean>;
  }
>()('agentlab/waits/WaitsRepository', {
  make: Effect.gen(function* make() {
    const db = yield* Database;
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
      open: () =>
        Effect.sync(() =>
          db
            .select()
            .from(waits)
            .where(inArray(waits.state, ['waiting', 'resetting']))
            .all(),
        ),
      add: (wait) => Effect.sync(() => db.insert(waits).values(wait).onConflictDoNothing().run()),
      changeState: (t3RunId, atMs, next) =>
        Effect.sync(() =>
          db.transaction((tx) => {
            const row = tx.select().from(waits).where(eq(waits.t3RunId, t3RunId)).get();
            if (!row) return undefined;
            const state = next(row.state);
            tx.update(waits).set({ state, updatedMs: atMs }).where(eq(waits.t3RunId, t3RunId)).run();
            return state;
          }),
        ),
      dueAt: (t3RunId, dueMs, atMs) =>
        Effect.sync(() => db.update(waits).set({ dueMs, updatedMs: atMs }).where(eq(waits.t3RunId, t3RunId)).run()),
      nextDue: (nowMs) =>
        Effect.sync(
          () =>
            db
              .select({ due: min(waits.dueMs) })
              .from(waits)
              .where(and(eq(waits.state, 'waiting'), eq(waits.why, 'limit'), gt(waits.dueMs, nowMs)))
              .get()?.due ?? undefined,
        ),
      retried: (threadId, sinceMs, why = 'retry') =>
        Effect.sync(
          () =>
            db
              .select({ n: count() })
              .from(waits)
              .where(
                and(
                  eq(waits.threadId, threadId),
                  eq(waits.why, why),
                  eq(waits.state, 'resumed'),
                  gt(waits.updatedMs, sinceMs),
                ),
              )
              .get()?.n ?? 0,
        ),
      ofCompanion: (thread) =>
        Effect.sync(
          () => db.all(sql`select 1 from chats where thread_id = ${thread} and companion_id is not null`).length > 0,
        ),
      driven: (threads, cut = false) =>
        Effect.sync(() => {
          if (!threads.length) return new Set<string>();
          const restarting = sql`select thread from watch_checks union select thread from watch_check_chats
              union select thread from qa_kit_runs where state = 'making'`;
          const rows = db.all<{ thread: string }>(
            // a companion's chat is its companion's, whatever run it looks at
            cut
              ? restarting
              : sql`select thread_id as thread from chats where run_id is not null and companion_id is null
                    union select thread from mentions union ${restarting}`,
          );
          return new Set(rows.flatMap((r) => (threads.includes(r.thread) ? [r.thread] : [])));
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
