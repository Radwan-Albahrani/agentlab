// companion.db's tasks, their ledger items, the lines of a case's thread, reviews and decisions: reads and writes, no
// rules. (The hub reads the same tables through hub/index.ts, on its own read-only connection.)
import type { DecisionRow, LineRow } from '@agentlab/platform/companion';
import { asc, eq, inArray, ne, notInArray, sql } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/utils/database.ts';
import { reviews } from '@/features/reviews/index.ts';
import { decisions, ledgerItems, tasks, thread, type CardRow } from './schema.ts';
import { cardColumns, lineInsert, recordColumns, recordOf, type ItemInsert } from './utils/columns.ts';

export type ReviewRowV2 = typeof reviews.$inferInsert;

// A task the companion follows, as stored: its record, ledger and review.
export interface StoredTask {
  id: string;
  record: Record<string, unknown>;
  items: (typeof ledgerItems.$inferSelect)[];
  review: typeof reviews.$inferSelect | null;
}

// A task's record to write: with its card when the companion has one for it (a new row gets the defaults otherwise).
export interface TaskWrite {
  id: string;
  record: Record<string, unknown>;
  createdMs: number;
  card: CardRow | null;
}

// What one save changed, written in one transaction.
export interface TasksBatch {
  tasks: TaskWrite[];
  gone: string[]; // task ids: their rows go, with their items, review and decisions
  items: ItemInsert[];
  goneItems: string[]; // ledger item ids
  reviews: ReviewRowV2[];
  goneReviews: string[]; // task ids
}

// The thread lines of a task's case that are all of its conversation: the ids of the rows to keep.
export interface LinesWhole {
  task: string;
  keep: string[];
}

export class TasksRepository extends Context.Service<
  TasksRepository,
  {
    readonly followed: Effect.Effect<StoredTask[]>;
    readonly save: (batch: TasksBatch) => Effect.Effect<void>;
    readonly cards: (rows: readonly CardRow[]) => Effect.Effect<void>;
    readonly decisions: (rows: readonly DecisionRow[]) => Effect.Effect<void>;
    readonly answered: Effect.Effect<DecisionRow[]>;
    readonly lines: (rows: readonly LineRow[], whole?: LinesWhole) => Effect.Effect<string[]>;
  }
>()('agentlab/companion/tasks/TasksRepository') {
  static readonly layer = Layer.effect(
    TasksRepository,
    Effect.gen(function* make() {
      const db = yield* Database;
      const now = () => Date.now();

      const followed = Effect.sync((): StoredTask[] => {
        const rows = db.select().from(tasks).where(eq(tasks.followed, true)).all();
        const items = Map.groupBy(
          db.select().from(ledgerItems).orderBy(asc(ledgerItems.taskId), asc(ledgerItems.seq)).all(),
          (i) => i.taskId,
        );
        const shown = new Map(
          db
            .select()
            .from(reviews)
            .all()
            .map((r) => [r.taskId, r]),
        );
        return rows.map((r) => ({
          id: r.id,
          record: recordOf(r),
          items: items.get(r.id) ?? [],
          review: shown.get(r.id) ?? null,
        }));
      });

      const save = (batch: TasksBatch) =>
        Effect.sync(() => {
          const at = now();
          db.transaction((tx) => {
            for (const t of batch.tasks) {
              const card = t.card ? cardColumns(t.card) : {};
              const record = recordColumns(t.record);
              tx.insert(tasks)
                .values({ createdMs: t.createdMs, ...card, ...record, id: t.id, followed: true, updatedMs: at })
                .onConflictDoUpdate({ target: tasks.id, set: { ...card, ...record, followed: true, updatedMs: at } })
                .run();
            }
            if (batch.gone.length) tx.delete(tasks).where(inArray(tasks.id, batch.gone)).run();
            for (const i of batch.items) {
              const { id: _id, ...rest } = i;
              tx.insert(ledgerItems).values(i).onConflictDoUpdate({ target: ledgerItems.id, set: rest }).run();
            }
            if (batch.goneItems.length) tx.delete(ledgerItems).where(inArray(ledgerItems.id, batch.goneItems)).run();
            for (const r of batch.reviews) {
              const { taskId: _taskId, ...rest } = r;
              tx.insert(reviews).values(r).onConflictDoUpdate({ target: reviews.taskId, set: rest }).run();
            }
            if (batch.goneReviews.length) tx.delete(reviews).where(inArray(reviews.taskId, batch.goneReviews)).run();
          });
        });

      const cards = (rows: readonly CardRow[]) =>
        Effect.sync(() => {
          const at = now();
          db.transaction((tx) => {
            for (const c of rows)
              tx.update(tasks)
                .set({ ...cardColumns(c), updatedMs: at })
                .where(eq(tasks.id, c.id))
                .run();
          });
        });

      // The decisions now: these rows (a task's only while its row is there), every other one gone.
      const writeDecisions = (rows: readonly DecisionRow[]) =>
        Effect.sync(() => {
          db.transaction((tx) => {
            const ids = rows.map((r) => r.id);
            if (ids.length) tx.delete(decisions).where(notInArray(decisions.id, ids)).run();
            else tx.delete(decisions).run();
            for (const r of rows) {
              const row = {
                taskId: sql<string | null>`(select ${tasks.id} from ${tasks} where ${tasks.id} = ${r.task})`,
                kind: r.kind,
                state: r.state,
                atMs: Math.round(r.at * 1000),
                title: r.title,
                body: r.body,
                who: r.who,
                yes: r.yes,
                no: r.no,
                result: r.result,
                change: r.change,
              };
              tx.insert(decisions)
                .values({ id: r.id, ...row })
                .onConflictDoUpdate({ target: decisions.id, set: row })
                .run();
            }
          });
        });

      const answered = Effect.sync(() =>
        db
          .select()
          .from(decisions)
          .where(ne(decisions.state, 'waiting'))
          .orderBy(asc(decisions.atMs))
          .all()
          .map((r): DecisionRow => ({
            id: r.id,
            kind: r.kind,
            state: r.state,
            at: r.atMs / 1000,
            title: r.title,
            body: r.body,
            who: r.who,
            task: r.taskId ?? '',
            yes: r.yes,
            no: r.no,
            result: r.result,
            change: r.change,
          })),
      );

      // Upsert thread messages of the cases; with `whole`, the rows of that task but those in `whole.keep` are removed
      // (the ids removed come back).
      const lines = (rows: readonly LineRow[], whole?: LinesWhole) =>
        Effect.sync((): string[] => {
          const at = now() / 1000;
          return db.transaction((tx) => {
            for (const r of rows) {
              const { id: _id, ...rest } = lineInsert(r, at);
              tx.insert(thread).values(lineInsert(r, at)).onConflictDoUpdate({ target: thread.id, set: rest }).run();
            }
            if (!whole) return [];
            const keep = new Set(whole.keep);
            const stale = tx
              .select({ id: thread.id })
              .from(thread)
              .where(eq(thread.task, whole.task))
              .all()
              .map((r) => r.id)
              .filter((id) => !keep.has(id));
            if (stale.length) tx.delete(thread).where(inArray(thread.id, stale)).run();
            return stale;
          });
        });

      return TasksRepository.of({ followed, save, cards, decisions: writeDecisions, answered, lines });
    }),
  );
}
