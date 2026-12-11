// companion.db's tasks, their ledger items, the lines of a case's thread, reviews and decisions: reads and writes, no
// rules. (The hub reads the same tables through hub/index.ts, on its own read-only connection.)
import type { Phase } from '@agentlab/core/companion-model';
import type { DecisionRow, LineRow } from '@agentlab/platform/companion';
import { asc, eq, inArray, ne, notInArray, sql } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { reviews } from '@/features/reviews/index.ts';
import { decisions, ledgerItemMsgs, ledgerItems, taskPrs, tasks, thread, type CardRow } from './schema.ts';
import { cardColumns, lineInsert, recordColumns, recordOf, type ItemInsert } from './utils/columns.ts';

export type ReviewRowV2 = typeof reviews.$inferInsert;

// A ledger item as stored: its row, with the messages it posted.
export type StoredItem = typeof ledgerItems.$inferSelect & { msgs: [string, string][] };

// A task the companion follows, as stored: its record, ledger and review.
export interface StoredTask {
  id: string;
  record: Record<string, unknown>;
  items: StoredItem[];
  review: typeof reviews.$inferSelect | null;
}

// A task's record to write: with its card when the companion has one for it (a new row gets the defaults otherwise), and
// the phase the card shows (the record's until it has one).
export interface TaskWrite {
  id: string;
  record: Record<string, unknown>;
  createdMs: number;
  card: CardRow | null;
  phase?: Phase;
}

// A ledger item's row and the messages it posted.
export interface ItemWrite {
  row: ItemInsert;
  msgs: [string, string][];
}

// What one save changed, written in one transaction.
export interface TasksBatch {
  tasks: TaskWrite[];
  gone: string[]; // task ids: their rows go, with their items, review and decisions
  items: ItemWrite[];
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
>()('agentlab/tasks/TasksRepository', {
  make: Effect.gen(function* make() {
    const db = yield* Database;
    const now = () => Date.now();

    const followed = Effect.sync((): StoredTask[] => {
      const rows = db.select().from(tasks).where(eq(tasks.followed, true)).all();
      const prs = Map.groupBy(
        db.select().from(taskPrs).orderBy(asc(taskPrs.taskId), asc(taskPrs.position)).all(),
        (p) => p.taskId,
      );
      const spots = Map.groupBy(
        db.select().from(ledgerItemMsgs).orderBy(asc(ledgerItemMsgs.itemId), asc(ledgerItemMsgs.position)).all(),
        (m) => m.itemId,
      );
      const items = Map.groupBy(
        db
          .select()
          .from(ledgerItems)
          .orderBy(asc(ledgerItems.taskId), asc(ledgerItems.seq))
          .all()
          .map((i): StoredItem => ({ ...i, msgs: (spots.get(i.id) ?? []).map((m) => [m.channel, m.ts]) })),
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
        record: recordOf(
          r,
          (prs.get(r.id) ?? []).map((p) => p.url),
        ),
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
            const [record, prs] = recordColumns(t.record);
            const columns = { ...card, ...record, ...(record.phase || !t.phase ? {} : { phase: t.phase }) };
            tx.insert(tasks)
              .values({ createdMs: t.createdMs, ...columns, id: t.id, followed: true, updatedMs: at })
              .onConflictDoUpdate({ target: tasks.id, set: { ...columns, followed: true, updatedMs: at } })
              .run();
            tx.delete(taskPrs).where(eq(taskPrs.taskId, t.id)).run();
            if (prs.length)
              tx.insert(taskPrs)
                .values(prs.map((url, position) => ({ taskId: t.id, position, url })))
                .run();
          }
          if (batch.gone.length) tx.delete(tasks).where(inArray(tasks.id, batch.gone)).run();
          for (const { row, msgs } of batch.items) {
            const { id: _id, ...rest } = row;
            tx.insert(ledgerItems).values(row).onConflictDoUpdate({ target: ledgerItems.id, set: rest }).run();
            tx.delete(ledgerItemMsgs).where(eq(ledgerItemMsgs.itemId, row.id)).run();
            if (msgs.length)
              tx.insert(ledgerItemMsgs)
                .values(msgs.map(([channel, ts], position) => ({ itemId: row.id, position, channel, ts })))
                .run();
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

    return { followed, save, cards, decisions: writeDecisions, answered, lines };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
