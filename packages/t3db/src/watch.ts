// What the hub's phone pings read of a T3 database in one poll, with a query per kind (never one per chat): the hub
// reads it itself for container agents and asks the host agent's Accounts app, whose T3 data no container may mount.
import { and, asc, desc, eq, gt, gte, inArray, like, notInArray, sql } from 'drizzle-orm';
import { field, isOpen, isWorker, textOf, type T3 } from './index.ts';
import { Message, Project, Request, Run, Thread, TurnItem } from './schema.ts';

export type Json = Record<string, unknown>;

// How far the hub has read: the newest run end and the newest request it has seen.
export interface WatchMark {
  runs: string;
  requests: string;
}

// A top-level chat the hub is following: its latest run, its project and when its first run was requested.
export interface WatchJob {
  tid: string;
  rid: string;
  projId: string | null;
  start: string | null;
}

// No mark yet: only where the database is now (the hub starts from now, no backlog).
export interface WatchAsk {
  mark: WatchMark | null;
  jobs: WatchJob[];
}

export interface FinishedRun {
  rid: string;
  tid: string;
  status: string | null;
  started: string | null;
  done: string | null;
  title: string | null;
  worker: boolean;
  projId: string | null;
  proj: string | null;
}

export interface NewRequest {
  rqid: string;
  tid: string;
  kind: string | null;
  created: string | null;
  status: string | null;
  title: string | null;
  proj: string | null;
}

export interface WorkerRun {
  projectId: string;
  requestedAt: string;
  going: boolean; // no end time, and not cancelled
}

export interface Watched {
  start: WatchMark | null; // only when asked with no mark
  runs: FinishedRun[]; // ended after the mark, oldest first
  requests: NewRequest[]; // made after the mark, oldest first
  texts: Record<string, string>; // run -> its last assistant message, for the jobs' and the runs' (not workers')
  running: string[]; // of those chats, the ones with a run going
  workers: WorkerRun[]; // in their projects since the oldest of them began
  errors: Record<string, Json>; // failed run -> its error turn item
  items: Record<string, Json[]>; // chat with a pending request -> its newest request turn items
}

export function watch(db: T3, ask: WatchAsk): Watched {
  const none = { runs: [], requests: [], texts: {}, running: [], workers: [], errors: {}, items: {} };
  if (!ask.mark) {
    const runs = db
      .select({ m: sql<string>`coalesce(max(${Run.completedAt}), '')` })
      .from(Run)
      .get();
    const requests = db
      .select({ m: sql<string>`coalesce(max(${Request.createdAt}), '')` })
      .from(Request)
      .get();
    return { ...none, start: { runs: runs?.m ?? '', requests: requests?.m ?? '' } };
  }
  const runs = db
    .select({
      rid: Run.runId,
      tid: Run.threadId,
      status: Run.status,
      started: Run.requestedAt,
      done: Run.completedAt,
      title: Thread.title,
      worker: sql<number>`${isWorker()}`,
      projId: Thread.projectId,
      proj: Project.title,
    })
    .from(Run)
    .innerJoin(Thread, eq(Thread.threadId, Run.threadId))
    .leftJoin(Project, eq(Project.projectId, Thread.projectId))
    .where(gt(Run.completedAt, ask.mark.runs))
    .orderBy(asc(Run.completedAt))
    .all()
    .map((r) => ({ ...r, worker: Boolean(r.worker) }));
  const requests = db
    .select({
      rqid: Request.runtimeRequestId,
      tid: Request.threadId,
      kind: Request.kind,
      created: Request.createdAt,
      status: Request.status,
      title: Thread.title,
      proj: Project.title,
    })
    .from(Request)
    .innerJoin(Thread, eq(Thread.threadId, Request.threadId))
    .leftJoin(Project, eq(Project.projectId, Thread.projectId))
    .where(gt(Request.createdAt, ask.mark.requests))
    .orderBy(asc(Request.createdAt))
    .all();
  const judged = runs.filter((r) => !r.worker && r.status !== 'cancelled');
  const spans = [
    ...ask.jobs.map((j): [string | null, string | null] => [j.projId, j.start]),
    ...judged.map((r): [string | null, string | null] => [r.projId, r.started]),
  ].filter((s): s is [string, string] => s[0] !== null && s[1] !== null);
  const oldest = spans.map(([, start]) => start).sort()[0];
  const failed = runs.filter((r) => !r.worker && r.status === 'failed');
  return {
    start: null,
    runs,
    requests,
    texts: Object.fromEntries(lastTexts(db, new Set([...ask.jobs.map((j) => j.rid), ...judged.map((r) => r.rid)]))),
    running: [...runningChats(db, new Set([...ask.jobs.map((j) => j.tid), ...judged.map((r) => r.tid)]))],
    workers: oldest === undefined ? [] : workerRuns(db, new Set(spans.map(([p]) => p)), oldest),
    errors: Object.fromEntries(runErrors(db, new Set(failed.map((r) => r.tid)), new Set(failed.map((r) => r.rid)))),
    items: Object.fromEntries(
      requestItems(db, new Set(requests.filter((r) => r.status === 'pending').map((r) => r.tid))),
    ),
  };
}

// {run: its last assistant message}, for all of them in one query.
export function lastTexts(db: T3, runIds: ReadonlySet<string>): Map<string, string> {
  const out = new Map<string, string>();
  if (!runIds.size) return out;
  const rows = db
    .select({ run: Message.runId, text: textOf(Message.payload) })
    .from(Message)
    .where(and(inArray(Message.runId, [...runIds]), eq(Message.role, 'assistant')))
    .orderBy(asc(Message.createdAt))
    .all();
  for (const r of rows) if (r.run) out.set(r.run, r.text ?? '');
  return out;
}

// {run: its error turn item}, for all of them in one query (the last one of a run wins).
export function runErrors(db: T3, threads: ReadonlySet<string>, runIds: ReadonlySet<string>): Map<string, Json> {
  const out = new Map<string, Json>();
  if (!runIds.size) return out;
  const runOf = field(TurnItem.payload, 'runId');
  const rows = db
    .select({ run: runOf, payload: TurnItem.payload })
    .from(TurnItem)
    .where(and(inArray(TurnItem.threadId, [...threads]), eq(TurnItem.type, 'error'), inArray(runOf, [...runIds])))
    .orderBy(asc(TurnItem.ordinal))
    .all();
  for (const r of rows) if (r.run) out.set(r.run, r.payload);
  return out;
}

// {chat: its 20 newest request turn items, newest first}, for all of them in one query.
export function requestItems(db: T3, threadIds: ReadonlySet<string>): Map<string, Json[]> {
  const out = new Map<string, Json[]>();
  if (!threadIds.size) return out;
  const rows = db
    .select({ thread: TurnItem.threadId, payload: TurnItem.payload })
    .from(TurnItem)
    .where(and(inArray(TurnItem.threadId, [...threadIds]), like(TurnItem.type, '%request%')))
    .orderBy(desc(TurnItem.ordinal))
    .all();
  for (const r of rows) {
    const mine = out.get(r.thread) ?? [];
    const item = r.payload as unknown;
    if (mine.length < 20 && item && typeof item === 'object' && !Array.isArray(item)) mine.push(item as Json);
    out.set(r.thread, mine);
  }
  return out;
}

// The chats among these with a run that has no end time yet.
export function runningChats(db: T3, threadIds: ReadonlySet<string>): Set<string> {
  if (!threadIds.size) return new Set();
  const rows = db
    .select({ thread: Run.threadId })
    .from(Run)
    .where(and(inArray(Run.threadId, [...threadIds]), isOpen()))
    .all();
  return new Set(rows.map((r) => r.thread));
}

// Runs of worker chats in these projects, requested at `since` or later.
export function workerRuns(db: T3, projectIds: ReadonlySet<string>, since: string): WorkerRun[] {
  if (!projectIds.size) return [];
  const going = sql<number>`${and(isOpen(), notInArray(Run.status, ['cancelled']))}`;
  const rows = db
    .select({ project: Thread.projectId, at: Run.requestedAt, going })
    .from(Run)
    .innerJoin(Thread, eq(Thread.threadId, Run.threadId))
    .where(and(isWorker(), inArray(Thread.projectId, [...projectIds]), gte(Run.requestedAt, since)))
    .all();
  return rows
    .filter((r): r is { project: string; at: string; going: number } => r.project !== null && r.at !== null)
    .map((r) => ({ projectId: r.project, requestedAt: r.at, going: Boolean(r.going) }));
}
