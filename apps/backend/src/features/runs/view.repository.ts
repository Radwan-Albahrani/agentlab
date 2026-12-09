// run_view and run_requests: reads and writes only, runs as stored (the agent's last report, no request shown over it).
import { and, asc, count, desc, eq, inArray, sql } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Docket } from '../../entry/docket/base.ts';
import { runRequests, runView } from './view.schema.ts';
import { toColumns, toRun, type RunRow } from './utils/rows.ts';

export type RequestRow = typeof runRequests.$inferSelect;
export type RequestPatch = Partial<Pick<RequestRow, 'state' | 'why' | 'sentMs' | 'payload'>>;

export interface RunViewStore {
  get(id: string): RunRow | undefined;
  // the newest run of each issue (by when it started)
  latestOf(issues: string[]): Map<string, RunRow>;
  ofIssues(issues: string[]): RunRow[];
  ofAgents(agents: string[], stages?: readonly string[]): RunRow[];
  countOf(issue: string): number;
  // the issue's runs, the newest first (at most `limit`)
  newest(issue: string, limit: number): RunRow[];
  insert(run: RunRow): void;
  save(id: string, patch: Partial<RunRow>): void;
  // every run in `stage`
  inStage(stage: string): string[];
  addRequest(row: RequestRow): void;
  request(id: string): RequestRow | undefined;
  saveRequest(id: string, patch: RequestPatch): void;
  // the requests of these runs that matter to what a card shows: not yet done, the oldest first
  pending(runs: string[]): RequestRow[];
}

export class RunViewRepository extends Context.Service<RunViewRepository, RunViewStore>()('docket/RunViewRepository') {
  static readonly layer = Layer.effect(
    RunViewRepository,
    Effect.map(Docket, ({ db }) => ({
      get: (id) => {
        const row = db.select().from(runView).where(eq(runView.id, id)).get();
        return row && toRun(row);
      },
      latestOf: (issues) => {
        const out = new Map<string, RunRow>();
        if (!issues.length) return out;
        const rows = db
          .select()
          .from(runView)
          .where(inArray(runView.issueId, issues))
          .orderBy(asc(runView.startedMs))
          .all();
        for (const row of rows) out.set(row.issueId, toRun(row)); // a later start replaces an earlier
        return out;
      },
      ofIssues: (issues) =>
        issues.length ? db.select().from(runView).where(inArray(runView.issueId, issues)).all().map(toRun) : [],
      ofAgents: (agents, stages) =>
        agents.length
          ? db
              .select()
              .from(runView)
              .where(
                stages
                  ? and(inArray(runView.agent, agents), inArray(runView.stage, [...stages] as never[]))
                  : inArray(runView.agent, agents),
              )
              .orderBy(desc(runView.updatedMs))
              .all()
              .map(toRun)
          : [],
      countOf: (issue) => db.select({ n: count() }).from(runView).where(eq(runView.issueId, issue)).get()?.n ?? 0,
      newest: (issue, limit) =>
        db
          .select()
          .from(runView)
          .where(eq(runView.issueId, issue))
          .orderBy(desc(runView.startedMs))
          .limit(limit)
          .all()
          .map(toRun),
      insert: (run) => {
        db.insert(runView)
          .values({ ...toColumns(run) } as typeof runView.$inferInsert)
          .run();
      },
      save: (id, patch) => {
        db.update(runView).set(toColumns(patch)).where(eq(runView.id, id)).run();
      },
      inStage: (stage) =>
        db
          .select({ id: runView.id })
          .from(runView)
          .where(eq(runView.stage, stage as never))
          .all()
          .map((r) => r.id),
      addRequest: (row) => {
        db.insert(runRequests).values(row).run();
      },
      request: (id) => db.select().from(runRequests).where(eq(runRequests.id, id)).get(),
      saveRequest: (id, patch) => {
        db.update(runRequests).set(patch).where(eq(runRequests.id, id)).run();
      },
      pending: (runs) =>
        runs.length
          ? db
              .select()
              .from(runRequests)
              .where(and(inArray(runRequests.runId, runs), inArray(runRequests.state, ['queued', 'sent', 'refused'])))
              .orderBy(asc(runRequests.createdMs), sql`rowid`)
              .all()
          : [],
    })),
  );
}
