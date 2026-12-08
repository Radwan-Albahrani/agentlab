// What a companion reads of its chats in T3's database, free of any config so its T3 reader thread can run it too: a
// chat's snapshot, its latest error, the chats with an open run, what a side answer tells of a chat, the projects.
import { and, asc, desc, eq, gt, inArray, isNull, like, not, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import {
  answeredByMessage,
  epoch,
  field,
  isAsk,
  isOpen,
  parentOf,
  readT3,
  textOf,
  typedInT3,
  type T3,
} from './index.ts';
import { Message, Project, Request, Run, Thread, TurnItem } from './schema.ts';
import { settled } from './stopped.ts';

type Json = Record<string, unknown>;

// A chat's state at a glance: its runs, new answers, open questions, workers and pull requests.
export interface Snapshot {
  running: boolean;
  last_status: string | null;
  last_done: string | null;
  messages: [string, string | null, string | null][]; // [id, created_at, text] of new answers
  requests: [string, string | null, Json][]; // [id, kind, its turn item] of questions the chat waits on
  asked: Json[]; // questions answered by any message (the turn ended on them)
  workers: [string, string | null, boolean][]; // [thread id, title, running]
  prs: Json[];
  interrupted_at: string | null;
  typed: string | null; // the chat's latest ask when the owner typed it in T3 itself, else null
  title?: string | null; // the chat's title now (it is renamed by the agent or in T3)
}

// A worker chat of a lead: [thread id, title, updated_at, has an open run].
export type Child = [string, string | null, string | null, boolean];

function isJson(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function list(v: unknown): Json[] {
  return Array.isArray(v) ? v.filter(isJson) : [];
}

// [status, completed_at] of each chat's latest run, an open one first, then by completion.
function lastRuns(db: T3, tids: string[]): Map<string, [string | null, string | null]> {
  const ranked = db
    .select({
      thread: Run.threadId,
      status: Run.status,
      done: Run.completedAt,
      rn: sql<number>`row_number() over (partition by ${Run.threadId} order by (${Run.completedAt} is null) desc, ${Run.completedAt} desc)`.as(
        'rn',
      ),
    })
    .from(Run)
    .where(inArray(Run.threadId, tids))
    .as('ranked');
  const rows = db.select().from(ranked).where(eq(ranked.rn, 1)).all();
  return new Map(rows.map((r) => [r.thread, [r.status, r.done]]));
}

const NATIVE_AGENT = /native-thread.*?([0-9a-f]{12,})$/;
const SUBAGENT_STALE = 20 * 60;

// A Claude subagent's chat has no T3 runs: it is working until the lead hears its report (by its agent id).
export function subagentBusy(wTid: string, updated: string | null, reported: readonly string[], now?: number): boolean {
  const m = NATIVE_AGENT.exec(wTid);
  const id = m?.[1];
  if (!id) return false;
  if (reported.some((text) => text.includes(id))) return false;
  return (now ?? Date.now() / 1000) - epoch(updated) < SUBAGENT_STALE;
}

// The text of the chat's latest ask when the owner typed it in T3; null when the companion sent it.
function lastAsk(db: T3, tid: string): string | null {
  const row = db
    .select({ typed: typedInT3(), text: textOf(Message.payload) })
    .from(Message)
    .where(and(eq(Message.threadId, tid), eq(Message.role, 'user'), isAsk()))
    .orderBy(desc(Message.createdAt))
    .limit(1)
    .get();
  return row && Number(row.typed) ? (row.text ?? '') : null;
}

// The worker chats of each lead in `leads`: one scan of the chats, however many leads.
export function workersOf(db: T3, leads: string[]): Map<string, Child[]> {
  const out = new Map<string, Child[]>(leads.map((t) => [t, []]));
  if (!leads.length) return out;
  const child = alias(Thread, 'child');
  const running = sql<number>`exists (select 1 from ${Run} where ${Run.threadId} = ${child.threadId} and ${Run.completedAt} is null)`;
  const parent = parentOf(child.payload);
  const rows = db
    .select({ id: child.threadId, title: child.title, running, updated: child.updatedAt, parent })
    .from(child)
    .where(leads.length === 1 ? eq(parent, leads[0] ?? '') : inArray(parent, leads))
    .all();
  for (const r of rows) out.get(r.parent ?? '')?.push([r.id, r.title, r.updated, Boolean(Number(r.running))]);
  return out;
}

// One chat's snapshot (its new answers after `sinceIso`); `children` when workersOf already read them.
export function snapshotIn(db: T3, tid: string, sinceIso: string, now: number, children?: Child[]): Snapshot {
  const openRun = db
    .select({ id: Run.runId })
    .from(Run)
    .where(and(eq(Run.threadId, tid), isOpen()))
    .limit(1)
    .get();
  const msgs = db
    .select({ id: Message.messageId, at: Message.createdAt, text: textOf(Message.payload) })
    .from(Message)
    .where(
      and(
        eq(Message.threadId, tid),
        eq(Message.role, 'assistant'),
        eq(Message.streaming, 0),
        gt(Message.createdAt, sinceIso),
      ),
    )
    .orderBy(asc(Message.createdAt))
    .all()
    .map((m): [string, string | null, string | null] => [m.id, m.at, m.text]);
  const pending = db
    .select({ id: Request.runtimeRequestId, kind: Request.kind, byMessage: answeredByMessage() })
    .from(Request)
    .where(and(eq(Request.threadId, tid), eq(Request.status, 'pending')))
    .all()
    .map((r) => ({ id: r.id, kind: r.kind, byMessage: Boolean(Number(r.byMessage)) }));
  const items = new Map<string, Json>();
  if (pending.length) {
    const recent = db
      .select({ payload: TurnItem.payload })
      .from(TurnItem)
      .where(and(eq(TurnItem.threadId, tid), like(TurnItem.type, '%request%')))
      .orderBy(desc(TurnItem.ordinal))
      .limit(20)
      .all()
      .map((r) => r.payload);
    for (const p of pending) {
      const found = recent.find((it) => it['requestId'] === p.id);
      if (found) items.set(p.id, found);
    }
  }
  const found = children ?? workersOf(db, [tid]).get(tid) ?? [];
  // what the lead was told, read only when a Claude subagent's report could be among it
  const reported = found.some(([id]) => NATIVE_AGENT.test(id))
    ? db
        .select({ text: textOf(Message.payload) })
        .from(Message)
        .where(and(eq(Message.threadId, tid), eq(Message.role, 'user')))
        .all()
        .map((r) => r.text ?? '')
    : [];
  const workers = found.map(([id, title, updated, open]): [string, string | null, boolean] => [
    id,
    title,
    open || subagentBusy(id, updated, reported, now),
  ]);
  const typed = lastAsk(db, tid);
  const chats = [tid, ...workers.map(([w]) => w)];
  const runs = lastRuns(db, chats);
  const lastRun = runs.get(tid);
  const interrupted = chats
    .map((t) => runs.get(t))
    .filter((r): r is [string | null, string | null] => r?.[0] === 'interrupted' && Boolean(r[1]))
    .map((r) => r[1] ?? '');
  const rows = db
    .select({ id: Thread.threadId, title: Thread.title, payload: Thread.payload })
    .from(Thread)
    .where(inArray(Thread.threadId, chats))
    .all();
  const payloads = new Map(rows.map((r) => [r.id, r.payload]));
  const title = rows.find((r) => r.id === tid)?.title ?? null;
  const lead = payloads.get(tid);
  const prs = lead ? list(lead['pullRequests']) : [];
  for (const [w] of workers) {
    const pl = payloads.get(w);
    if (!pl) continue;
    prs.push(...list(pl['pullRequests']));
    if (isJson(pl['branchPullRequest'])) prs.push(pl['branchPullRequest']);
  }
  return {
    running: Boolean(openRun),
    last_status: lastRun?.[0] ?? null,
    last_done: lastRun?.[1] ?? null,
    messages: msgs,
    requests: pending
      .filter((p) => !p.byMessage)
      .map((p): [string, string | null, Json] => [p.id, p.kind, items.get(p.id) ?? {}]),
    asked: pending.filter((p) => p.byMessage).map((p) => items.get(p.id) ?? {}),
    workers,
    prs,
    interrupted_at: interrupted.length ? (interrupted.sort().at(-1) ?? null) : null,
    typed,
    title,
  };
}

// The chat's latest `error` turn item, as T3 wrote it (JSON), or ''.
export function runErrorIn(db: T3, tid: string): string {
  const payload = db
    .select({ payload: TurnItem.payload })
    .from(TurnItem)
    .where(and(eq(TurnItem.threadId, tid), eq(TurnItem.type, 'error')))
    .orderBy(desc(TurnItem.ordinal))
    .limit(1)
    .get()?.payload;
  return payload ? JSON.stringify(payload) : '';
}

// The chats with an open run, and their parents.
export function openChatsIn(db: T3): string[] {
  const rows = db
    .select({ thread: Run.threadId, parent: field(Thread.payload, 'lineage.parentThreadId') })
    .from(Run)
    .leftJoin(Thread, eq(Thread.threadId, Run.threadId))
    .where(isOpen())
    .all();
  return [...new Set(rows.flatMap((r) => [r.thread, r.parent]).filter((t): t is string => Boolean(t)))];
}

// One pass's reads, done together in one opening of the database: each chat's snapshot (by `thread since`), the
// latest error of each chat whose last run failed, and the chats with an open run.
export interface Batch {
  snapshots: Record<string, Snapshot>;
  errors: Record<string, string>;
  open: string[];
}

export function batchKey(tid: string, since: string): string {
  return `${tid} ${since}`;
}

export function readBatch(path: string, chats: [string, string][], now: number): Batch {
  return readT3(path, (db) => {
    const kids = workersOf(db, [...new Set(chats.map(([t]) => t))]);
    const snapshots: Record<string, Snapshot> = {};
    const errors: Record<string, string> = {};
    for (const [tid, since] of chats) {
      const s = snapshotIn(db, tid, since, now, kids.get(tid));
      snapshots[batchKey(tid, since)] = s;
      if (s.last_status === 'failed') errors[tid] = runErrorIn(db, tid);
    }
    return { snapshots, errors, open: openChatsIn(db) };
  });
}

// The chat's run that ended last, and why its chat counts as settled ('' while it does not); ['', ''] with none.
export function lastEnded(db: T3, tid: string): [run: string, settledBy: string] {
  const last = db
    .select({ run: Run.runId })
    .from(Run)
    .where(and(eq(Run.threadId, tid), not(isOpen())))
    .orderBy(desc(Run.completedAt))
    .limit(1)
    .get();
  return last ? [last.run, settled(db, [last.run])[last.run] ?? ''] : ['', ''];
}

const STEP_TEXT: Readonly<Record<string, string>> = {
  reasoning: 'text',
  assistant_message: 'text',
  command_execution: 'input',
  dynamic_tool: 'title',
};

// Each chat's latest steps, oldest first: what it thought, said and ran, one short line each.
export function stepsOf(db: T3, tids: string[], limit: number): Map<string, string[]> {
  const out = new Map<string, string[]>(tids.map((t) => [t, []]));
  if (!tids.length) return out;
  const ranked = db
    .select({
      thread: TurnItem.threadId,
      type: TurnItem.type,
      status: TurnItem.status,
      payload: TurnItem.payload,
      rn: sql<number>`row_number() over (partition by ${TurnItem.threadId} order by ${TurnItem.ordinal} desc)`.as('rn'),
    })
    .from(TurnItem)
    .where(and(inArray(TurnItem.threadId, tids), inArray(TurnItem.type, Object.keys(STEP_TEXT))))
    .as('ranked');
  const rows = db
    .select()
    .from(ranked)
    .where(sql`${ranked.rn} <= ${limit}`)
    .orderBy(asc(ranked.thread), desc(ranked.rn))
    .all();
  for (const r of rows) {
    const type = r.type ?? '';
    const key = STEP_TEXT[type] ?? 'text';
    const value = r.payload[key];
    const text = (
      typeof value === 'string' ? value : value === undefined || value === null ? '' : JSON.stringify(value)
    )
      .replaceAll('\n', ' ')
      .trim();
    if (text) {
      out
        .get(r.thread)
        ?.push(`${type.replaceAll('_', ' ')}${r.status === 'failed' ? ' (failed)' : ''}: ${text.slice(0, 200)}`);
    }
  }
  return out;
}

// The chat's latest finished messages by `role`, oldest first: [created_at, text with its whitespace collapsed].
export function said(db: T3, tid: string, role: string, limit: number): [string | null, string][] {
  const rows = db
    .select({ at: Message.createdAt, text: textOf(Message.payload) })
    .from(Message)
    .where(and(eq(Message.threadId, tid), eq(Message.role, role), eq(Message.streaming, 0)))
    .orderBy(desc(Message.createdAt))
    .limit(limit)
    .all();
  return rows.toReversed().map((r) => [r.at, (r.text ?? '').split(/\s+/).filter(Boolean).join(' ')]);
}

// The chat's first message from its owner (what it was asked), or ''.
export function firstAsk(db: T3, tid: string): string {
  return (
    db
      .select({ text: textOf(Message.payload) })
      .from(Message)
      .where(and(eq(Message.threadId, tid), eq(Message.role, 'user')))
      .orderBy(asc(Message.createdAt))
      .limit(1)
      .get()?.text ?? ''
  );
}

// A run of the chat was asked for after `iso`.
export function runAfter(db: T3, tid: string, iso: string): boolean {
  return Boolean(
    db
      .select({ id: Run.runId })
      .from(Run)
      .where(and(eq(Run.threadId, tid), gt(Run.requestedAt, iso)))
      .limit(1)
      .get(),
  );
}

// When the chat's oldest open run was asked for, or null with none.
export function openRunSince(db: T3, tid: string): string | null {
  return (
    db
      .select({ at: Run.requestedAt })
      .from(Run)
      .where(and(eq(Run.threadId, tid), isOpen()))
      .orderBy(asc(Run.requestedAt))
      .limit(1)
      .get()?.at ?? null
  );
}

export function lastAnswer(db: T3, tid: string): string {
  return (
    db
      .select({ text: textOf(Message.payload) })
      .from(Message)
      .where(and(eq(Message.threadId, tid), eq(Message.role, 'assistant'), eq(Message.streaming, 0)))
      .orderBy(desc(Message.createdAt))
      .limit(1)
      .get()?.text ?? ''
  );
}

// An open question box; a question answered by message just takes the next message.
export function waitingQuestion(db: T3, tid: string): boolean {
  return Boolean(
    db
      .select({ id: Request.runtimeRequestId })
      .from(Request)
      .where(
        and(
          eq(Request.threadId, tid),
          eq(Request.kind, 'user_input'),
          eq(Request.status, 'pending'),
          not(answeredByMessage()),
        ),
      )
      .limit(1)
      .get(),
  );
}

// T3's projects and its newest chats (up to `limit`), for routing a new chat.
export interface ProjectRows {
  projects: { id: string; title: string | null; root: string | null }[];
  chats: { project: string | null; title: string | null; payload: Json }[];
}

export function projectRows(db: T3, limit: number): ProjectRows {
  const projects = db
    .select({ id: Project.projectId, title: Project.title, root: Project.workspaceRoot })
    .from(Project)
    .where(isNull(Project.deletedAt))
    .all();
  const chats = db
    .select({ project: Thread.projectId, title: Thread.title, payload: Thread.payload })
    .from(Thread)
    .where(isNull(Thread.deletedAt))
    .orderBy(desc(Thread.createdAt))
    .limit(limit)
    .all();
  return { projects, chats };
}
