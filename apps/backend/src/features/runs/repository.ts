// runs.db's runs and effects rows: reads and writes only.
import { and, asc, desc, eq, inArray, ne, notExists, notInArray, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import type { Lane } from './utils/owed.ts';
import { OVER_STAGES } from './utils/over.ts';
import { effects, runs } from './schema.ts';

export type RunRecord = typeof runs.$inferSelect;
export type NewRun = typeof runs.$inferInsert;
export type EffectRow = typeof effects.$inferSelect;
export type NewEffect = Omit<typeof effects.$inferInsert, 'id'>;
// what a read of several runs carries of each
export type RunSummary = Pick<RunRecord, 'runId' | 'dispatch' | 'facts' | 'stage'>;
// the issue a dispatch names: Docket's id, or (from a Docket before ids) its board and identifier
export interface IssueRef {
  id: string | undefined;
  board: string;
  identifier: string;
}

export class RunsRepository extends Context.Service<
  RunsRepository,
  {
    readonly row: (runId: string) => Effect.Effect<RunRecord | undefined>;
    // the run and the runs of its issue (Docket names them in `earlier`; a Docket before ids is matched by board and
    // identifier), the newest first
    readonly ofIssue: (runId: string, issue: IssueRef, earlier: readonly string[]) => Effect.Effect<RunSummary[]>;
    // another run that has not ended works in this chat
    readonly threadReused: (runId: string, thread: string) => Effect.Effect<boolean>;
    // the newest run of each issue
    readonly newestPerIssue: () => Effect.Effect<RunSummary[]>;
    // the repository each other run of the board settled on, the newest first
    readonly projectsOnBoard: (runId: string, board: string) => Effect.Effect<string[]>;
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
    // the runs that are not over (stopped or merged)
    readonly going: () => Effect.Effect<string[]>;
    readonly stageOf: (runId: string) => Effect.Effect<string | undefined>;
  }
>()('agentlab/runs/RunsRepository', {
  make: Effect.gen(function* make() {
    const db = yield* Database;
    const summary = { runId: runs.runId, dispatch: runs.dispatch, facts: runs.facts, stage: runs.stage };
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
      ofIssue: (runId, issue, earlier) =>
        Effect.sync(() => {
          const same = issue.id
            ? inArray(runs.runId, [...earlier])
            : and(eq(runs.board, issue.board), eq(runs.identifier, issue.identifier));
          return db
            .select(summary)
            .from(runs)
            .where(or(eq(runs.runId, runId), same))
            .orderBy(desc(runs.updatedMs))
            .all();
        }),
      threadReused: (runId, thread) =>
        Effect.sync(
          () =>
            db
              .select({ runId: runs.runId })
              .from(runs)
              .where(and(ne(runs.runId, runId), notInArray(runs.stage, [...OVER_STAGES]), eq(runs.thread, thread)))
              .limit(1)
              .get() !== undefined,
        ),
      // a run is its issue's newest when no run of the issue is later (a tie goes to the larger id), by runs_issue_key
      newestPerIssue: () =>
        Effect.sync(() => {
          const later = alias(runs, 'later');
          return db
            .select(summary)
            .from(runs)
            .where(
              notExists(
                db
                  .select({ one: sql`1` })
                  .from(later)
                  .where(
                    and(
                      eq(later.issueKey, runs.issueKey),
                      sql`(${later.updatedMs}, ${later.runId}) > (${runs.updatedMs}, ${runs.runId})`,
                    ),
                  ),
              ),
            )
            .orderBy(desc(runs.updatedMs))
            .all();
        }),
      projectsOnBoard: (runId, board) =>
        Effect.sync(() =>
          db
            .select({ project: runs.project })
            .from(runs)
            .where(and(ne(runs.runId, runId), eq(runs.board, board)))
            .orderBy(desc(runs.updatedMs))
            .all()
            .flatMap((r) => (typeof r.project === 'string' && r.project ? [r.project] : [])),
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
              .set({ state: 'pending', tries: 0, dueMs: 0 })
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
      going: () =>
        Effect.sync(() =>
          db
            .select({ runId: runs.runId })
            .from(runs)
            .where(notInArray(runs.stage, ['stopped', 'merged']))
            .all()
            .map((r) => r.runId),
        ),
      stageOf: (runId) =>
        Effect.sync(() => db.select({ stage: runs.stage }).from(runs).where(eq(runs.runId, runId)).get()?.stage),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
