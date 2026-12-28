// runs.db's notes (the `agent_notes` table).
import { and, asc, count, eq, gt, isNull, lte } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import type { Outcome } from '@agentlab/core/notify';
import { Database } from '@/core/database.ts';
import { agentNotes } from './schema.ts';

export type NoteRow = typeof agentNotes.$inferSelect;

export class NotifyRepository extends Context.Service<
  NotifyRepository,
  {
    readonly add: (row: typeof agentNotes.$inferInsert) => Effect.Effect<void>;
    // the notes made after `since`, in all chats or in one
    readonly made: (since: number, thread?: string) => Effect.Effect<number>;
    // those made after `since` the hub has not taken, oldest first
    readonly pending: (since: number, max: number) => Effect.Effect<NoteRow[]>;
    readonly taken: (id: string, outcome: Outcome) => Effect.Effect<void>;
    readonly outcome: (id: string) => Effect.Effect<Outcome | null>;
    readonly drop: (before: number) => Effect.Effect<void>; // those made at `before` or earlier
  }
>()('agentlab/notify/NotifyRepository', {
  make: Effect.gen(function* make() {
    const db = yield* Database;
    return {
      add: (row) =>
        Effect.sync(() => {
          db.insert(agentNotes).values(row).run();
        }),
      made: (since, thread) =>
        Effect.sync(
          () =>
            db
              .select({ n: count() })
              .from(agentNotes)
              .where(
                and(gt(agentNotes.createdMs, since), thread === undefined ? undefined : eq(agentNotes.thread, thread)),
              )
              .get()?.n ?? 0,
        ),
      pending: (since, max) =>
        Effect.sync(() =>
          db
            .select()
            .from(agentNotes)
            .where(and(isNull(agentNotes.outcome), gt(agentNotes.createdMs, since)))
            .orderBy(asc(agentNotes.createdMs))
            .limit(max)
            .all(),
        ),
      taken: (id, outcome) =>
        Effect.sync(() => {
          db.update(agentNotes).set({ outcome }).where(eq(agentNotes.id, id)).run();
        }),
      outcome: (id) =>
        Effect.sync(() => db.select().from(agentNotes).where(eq(agentNotes.id, id)).get()?.outcome ?? null),
      drop: (before) =>
        Effect.sync(() => {
          db.delete(agentNotes).where(lte(agentNotes.createdMs, before)).run();
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
