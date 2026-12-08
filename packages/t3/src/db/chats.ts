// One chat as T3's database shows it, for the services that drive chats (through @agentlab/t3): its runs and its
// workers', its activity, the approvals it waits on, what a check run handed back, its model and mode.
import { and, desc, eq, inArray, isNull, like, max, notInArray, sql } from 'drizzle-orm';
import { epoch, parentOf, SETTLED, type T3 } from './index.ts';
import { asString as str } from '@agentlab/platform/utils/json';
import { Message, Project, Request, Run, Thread, TurnItem } from './schema.ts';

// The chats a chat started (its workers, its subagents).
export function childrenOf(db: T3, thread: string): string[] {
  return db
    .select({ id: Thread.threadId })
    .from(Thread)
    .where(eq(parentOf(Thread.payload), thread))
    .all()
    .map((t) => t.id);
}

export interface RunsRead {
  going: { thread: string; status: string }[]; // its runs, and those of chats it started, with no finished status
  last: string; // the status of its own run that ended last, or that started last while it goes ('' : none)
  ended: number; // when that run ended (epoch s, 0: none or not yet)
}

// The chat's runs and those of the chats it started (which T3's stop stops with it).
export function runsOf(db: T3, thread: string): RunsRead {
  const going = db
    .select({ thread: Run.threadId, status: Run.status })
    .from(Run)
    .where(and(inArray(Run.threadId, [thread, ...childrenOf(db, thread)]), notInArray(Run.status, SETTLED)))
    .all()
    .map((r) => ({ thread: r.thread, status: r.status ?? '' }));
  const last = db
    .select({ status: Run.status, ended: Run.completedAt })
    .from(Run)
    .where(eq(Run.threadId, thread))
    .orderBy(desc(sql`coalesce(${Run.completedAt}, ${Run.requestedAt})`), desc(Run.requestedAt))
    .limit(1)
    .get();
  return { going, last: last?.status ?? '', ended: epoch(last?.ended) };
}

// Whether the chat has a run without a finished status.
export function hasRunGoing(db: T3, thread: string): boolean {
  return (
    db
      .select({ id: Run.runId })
      .from(Run)
      .where(and(eq(Run.threadId, thread), notInArray(Run.status, SETTLED)))
      .limit(1)
      .all().length > 0
  );
}

// When the chat, or a chat it started, last showed activity (a change, a run asked or ended, a message), in epoch
// seconds; 0 when T3 shows none.
export function lastActivity(db: T3, thread: string): number {
  const threads = [thread, ...childrenOf(db, thread)];
  const changed = db
    .select({ at: max(Thread.updatedAt) })
    .from(Thread)
    .where(inArray(Thread.threadId, threads))
    .get();
  const ran = db
    .select({ asked: max(Run.requestedAt), ended: max(Run.completedAt) })
    .from(Run)
    .where(inArray(Run.threadId, threads))
    .get();
  const said = db
    .select({ at: max(Message.createdAt) })
    .from(Message)
    .where(inArray(Message.threadId, threads))
    .get();
  return Math.max(epoch(changed?.at), epoch(ran?.asked), epoch(ran?.ended), epoch(said?.at));
}

export interface Pending {
  requestId: string;
  kind: string; // command | file-read | file-change | mcp-elicitation | permission
  tool: string; // the tool it is for ("mcp__sentry__search_issues", "Bash"), '' when T3 doesn't show it
}

// The approvals the chat waits on, each with the tool it is for (Claude's request id carries its tool call's id).
export function pendingOf(db: T3, thread: string): Pending[] {
  const asks = db
    .select({ id: Request.runtimeRequestId, kind: Request.kind })
    .from(Request)
    .where(and(eq(Request.threadId, thread), eq(Request.status, 'pending')))
    .all();
  return asks.map((a) => {
    const call = /native-request:([\w-]+?):/.exec(a.id)?.[1] ?? '';
    const item = call
      ? db
          .select({ payload: TurnItem.payload })
          .from(TurnItem)
          .where(and(eq(TurnItem.threadId, thread), like(TurnItem.turnItemId, `%:native-item:${call}`)))
          .get()
      : undefined;
    return { requestId: a.id, kind: a.kind ?? '', tool: str(item?.payload['toolName']) };
  });
}

export function runStatusOf(db: T3, run: string): string {
  return db.select({ status: Run.status }).from(Run).where(eq(Run.runId, run)).get()?.status ?? '';
}

// The input the run handed T3's submit tool (its `json`, unparsed); undefined when none.
export function submittedBy(db: T3, run: string): unknown {
  const items = db
    .select({ payload: TurnItem.payload })
    .from(TurnItem)
    .where(and(eq(TurnItem.runId, run), eq(TurnItem.type, 'dynamic_tool'), eq(TurnItem.status, 'completed')))
    .orderBy(desc(TurnItem.ordinal))
    .all();
  const item = items.find((i) => str(i.payload['toolName']).endsWith('t3_submit_output'));
  const input = item?.payload['input'];
  return typeof input === 'object' && input !== null ? (input as Record<string, unknown>)['json'] : undefined;
}

// Whether T3 compacted the chat's context (it grew past what the model holds).
export function wasCompacted(db: T3, thread: string): boolean {
  const row = db
    .select({ id: TurnItem.turnItemId })
    .from(TurnItem)
    .where(and(eq(TurnItem.threadId, thread), eq(TurnItem.type, 'compaction')))
    .limit(1)
    .get();
  return row !== undefined;
}

// The chat's runtime mode as T3 keeps it ('' when T3 shows no such chat).
export function modeOf(db: T3, thread: string): string {
  return db.select({ mode: Thread.runtimeMode }).from(Thread).where(eq(Thread.threadId, thread)).get()?.mode ?? '';
}

// The model the chat's turns run on now ('' when T3 shows none).
export function modelOf(db: T3, thread: string): string {
  const row = db.select({ payload: Thread.payload }).from(Thread).where(eq(Thread.threadId, thread)).get();
  const selection = row?.payload['modelSelection'];
  return typeof selection === 'object' && selection !== null
    ? str((selection as Record<string, unknown>)['model'])
    : '';
}

// Every T3 project's folder, removed ones too (T3 keeps a removed project's row).
export function projectsOf(db: T3): { path: string; deleted: boolean }[] {
  return db
    .select({ path: Project.workspaceRoot, deleted: Project.deletedAt })
    .from(Project)
    .all()
    .map((r) => ({ path: r.path ?? '', deleted: Boolean(r.deleted) }));
}

// The agent's T3 projects (not deleted), with when a chat turn last ended in each (T3's time, null: none).
export function projectsEnded(db: T3): { root: string | null; ended: string | null }[] {
  return db
    .select({ root: Project.workspaceRoot, ended: max(Run.completedAt) })
    .from(Project)
    .leftJoin(Thread, eq(Thread.projectId, Project.projectId))
    .leftJoin(Run, eq(Run.threadId, Thread.threadId))
    .where(isNull(Project.deletedAt))
    .groupBy(Project.projectId)
    .all();
}
