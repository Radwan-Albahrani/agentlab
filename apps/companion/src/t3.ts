// The agent's T3: actions through the Accounts bridge (contracts' `bridge`, keyed by agent-key.txt), progress read
// from its database (read-only, @agentlab/t3db).
import { CallError, client, type Client } from '@agentlab/contracts';
import { bridge, health, KEY_HEADER } from '@agentlab/contracts/bridge';
import {
  Message,
  Request,
  Run,
  Thread,
  TurnItem,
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
} from '@agentlab/t3db';
import { and, asc, desc, eq, gt, inArray, like, not, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { BRIDGE, ID, T3 as T3_DIR, secret } from './config.ts';
import type { Json } from './shapes.ts';
import { say } from './when.ts';

export type Reply = { ok: true; delivery?: string } | { ok: false; error: string };

let calls: Client<typeof bridge> | null = null;
let fetcher: typeof fetch | undefined;

function api(): Client<typeof bridge> {
  calls ??= client(bridge, {
    base: BRIDGE,
    headers: { [KEY_HEADER]: secret('agent-key.txt') },
    ...(fetcher ? { fetch: fetcher } : {}),
  });
  return calls;
}

// Tests talk to a fake agent.
export function useFetch(f: typeof fetch | undefined): void {
  fetcher = f;
  calls = null;
  up = [-UP_FOR, false];
}

function why(error: unknown): string {
  if (error instanceof CallError) return error.message;
  return error instanceof Error ? error.message : String(error);
}

async function done(fn: () => Promise<unknown>): Promise<Reply> {
  try {
    await fn();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: why(error) };
  }
}

export function errorText(res: Reply): string {
  return res.ok ? '' : res.error.slice(0, 300);
}

export function dbPath(): string {
  return `${T3_DIR}/statev2.sqlite`;
}

function read<R>(fn: (db: T3) => R): R {
  return readT3(dbPath(), fn);
}

const UP_FOR = 2_000; // ms one health check answers for
let up: [number, boolean] = [-UP_FOR, false];

// The agent answers (it is down while its container restarts): one check a poll, not one per task.
export async function agentUp(): Promise<boolean> {
  if (performance.now() - up[0] < UP_FOR) return up[1];
  let ok = false;
  try {
    const res = await (fetcher ?? fetch)(BRIDGE + health.path, { signal: AbortSignal.timeout(3000) });
    ok = res.status === 200;
  } catch {
    ok = false;
  }
  up = [performance.now(), ok];
  return ok;
}

// Start a chat (fast: on the agent's fast model) -> [threadId, error]. requestId makes a retried start get the chat the
// first one opened.
export async function startThread(
  project: string,
  title: string,
  message: string,
  requestId: string,
  fast = false,
): Promise<[string | null, string]> {
  try {
    const { threadId } = await api().start({
      requestId: requestId.slice(0, 200),
      project,
      title: title.slice(0, 120),
      message,
      companion: ID,
      tier: fast ? 'fast' : 'default',
    });
    return [threadId, ''];
  } catch (error) {
    return [null, why(error) || 'no answer from T3'];
  }
}

// -> delivery 'queued' when T3 holds it until the chat's current step ends (it can't steer that run).
export async function send(thread: string, message: string): Promise<Reply> {
  try {
    const { delivery } = await api().send({ thread, message });
    return { ok: true, delivery };
  } catch (error) {
    return { ok: false, error: why(error) };
  }
}

// Answer the chat's open question box.
export async function answer(thread: string, message: string): Promise<Reply> {
  return done(() => api().respond({ thread, message }));
}

export async function stop(thread: string): Promise<Reply> {
  return done(() => api().stop({ thread }));
}

// A finished PR review: the agent drops the worktrees of its chat and its workers.
export async function release(thread: string): Promise<Reply> {
  return done(() => api().release({ thread }));
}

export async function escalate(thread: string): Promise<Reply> {
  return done(() => api().escalate({ thread }));
}

// One quick model call on the agent's own provider; '' when it failed.
export async function triage(prompt: string): Promise<{ ok: boolean; text: string; error: string }> {
  try {
    const { text } = await api().triage({ message: prompt.slice(0, 20_000) });
    return { ok: true, text, error: '' };
  } catch (error) {
    return { ok: false, text: '', error: why(error) };
  }
}

export async function handovers(): Promise<{ id: string; kind: 'review'; repo: string; number: number }[]> {
  return (await api().handovers({})).items;
}

export async function handBack(input: Parameters<Client<typeof bridge>['handBack']>[0]): Promise<void> {
  await api().handBack(input);
}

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

export function snapshot(tid: string, sinceIso: string): Snapshot {
  return read((db) => {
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
    const child = alias(Thread, 'child');
    const running = sql<number>`exists (select 1 from ${Run} where ${Run.threadId} = ${child.threadId} and ${Run.completedAt} is null)`;
    const found = db
      .select({ id: child.threadId, title: child.title, running, updated: child.updatedAt })
      .from(child)
      .where(eq(parentOf(child.payload), tid))
      .all();
    const reported = db
      .select({ text: textOf(Message.payload) })
      .from(Message)
      .where(and(eq(Message.threadId, tid), eq(Message.role, 'user')))
      .all()
      .map((r) => r.text ?? '');
    const workers = found.map((w): [string, string | null, boolean] => [
      w.id,
      w.title,
      Boolean(Number(w.running)) || subagentBusy(w.id, w.updated, reported),
    ]);
    const typed = lastAsk(db, tid);
    const chats = [tid, ...workers.map(([w]) => w)];
    const runs = lastRuns(db, chats);
    const lastRun = runs.get(tid);
    const interrupted = chats
      .map((t) => runs.get(t))
      .filter((r): r is [string | null, string | null] => r?.[0] === 'interrupted' && Boolean(r[1]))
      .map((r) => r[1] ?? '');
    const payloads = new Map(
      db
        .select({ id: Thread.threadId, payload: Thread.payload })
        .from(Thread)
        .where(inArray(Thread.threadId, chats))
        .all()
        .map((r) => [r.id, r.payload]),
    );
    const lead = payloads.get(tid);
    const title = db.select({ title: Thread.title }).from(Thread).where(eq(Thread.threadId, tid)).get()?.title ?? null;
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
  });
}

const STEP_TEXT: Readonly<Record<string, string>> = {
  reasoning: 'text',
  assistant_message: 'text',
  command_execution: 'input',
  dynamic_tool: 'title',
};

// Each chat's latest steps, oldest first: what it thought, said and ran, one short line each.
function stepsOf(db: T3, tids: string[], limit: number): Map<string, string[]> {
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

// An ISO time from T3 (UTC) as local time, e.g. 1:34 PM.
function local(iso: string | null | undefined): string {
  try {
    return iso ? say(epoch(iso)) : '';
  } catch {
    return iso ?? '';
  }
}

function said(db: T3, tid: string, role: string, limit: number): [string, string][] {
  const rows = db
    .select({ at: Message.createdAt, text: textOf(Message.payload) })
    .from(Message)
    .where(and(eq(Message.threadId, tid), eq(Message.role, role), eq(Message.streaming, 0)))
    .orderBy(desc(Message.createdAt))
    .limit(limit)
    .all();
  return rows.reverse().map((r) => [local(r.at), (r.text ?? '').split(/\s+/).filter(Boolean).join(' ')]);
}

// A compact record of a chat for a side answer: what was asked, its progress messages, its latest steps, workers, PRs
// and open question. Times are local.
export function digest(tid: string): string {
  const snap = snapshot(tid, '9999');
  const run = openRunSince(tid);
  const lines = [
    `Now: ${say()}`,
    run
      ? `Running: yes, since ${local(run)}`
      : `Running: no; last run ${snap.last_status || 'none'} at ${local(snap.last_done)}`,
  ];
  read((db) => {
    const first = db
      .select({ text: textOf(Message.payload) })
      .from(Message)
      .where(and(eq(Message.threadId, tid), eq(Message.role, 'user')))
      .orderBy(asc(Message.createdAt))
      .limit(1)
      .get()?.text;
    if (first)
      lines.push(`The request: ${(first.split('---')[0] ?? '').split(/\s+/).filter(Boolean).join(' ').slice(0, 700)}`);
    lines.push(
      'Messages to it since (oldest first):',
      ...said(db, tid, 'user', 6)
        .slice(1)
        .map(([at, t]) => `- [${at}] ${t.slice(0, 300)}`),
    );
    lines.push(
      'Its progress messages (oldest first):',
      ...said(db, tid, 'assistant', 12).map(([at, t]) => `- [${at}] ${t.slice(0, 300)}`),
    );
    lines.push('Its latest steps (oldest first):', ...(stepsOf(db, [tid], 6).get(tid) ?? []).map((x) => `- ${x}`));
    const workerSteps = stepsOf(
      db,
      snap.workers.map(([w]) => w),
      2,
    );
    for (const [w, title, isRunning] of snap.workers) {
      const last = workerSteps.get(w) ?? [];
      lines.push(
        `Worker "${title ?? ''}": ${isRunning ? 'running' : 'finished'}${last.length ? `; last: ${last.at(-1) ?? ''}` : ''}`,
      );
    }
  });
  for (const pr of snap.prs) if (typeof pr['url'] === 'string' && pr['url']) lines.push(`Pull request: ${pr['url']}`);
  if (snap.requests.length || snap.asked.length) lines.push('It is waiting on an answer to a question it asked.');
  return lines.join('\n');
}

export function busy(tid: string): boolean {
  const s = snapshot(tid, '9999');
  return s.running || s.workers.some(([, , r]) => r);
}

const OPEN_FOR = 1_000; // ms one read of the running chats answers for
let openChats: [number, Set<string>] = [-OPEN_FOR, new Set()];

// The chats with an open run, and their parents: one query a second, not a scan per task.
function runningChats(): Set<string> {
  if (performance.now() - openChats[0] < OPEN_FOR) return openChats[1];
  const rows = read((db) =>
    db
      .select({ thread: Run.threadId, parent: field(Thread.payload, 'lineage.parentThreadId') })
      .from(Run)
      .leftJoin(Thread, eq(Thread.threadId, Run.threadId))
      .where(isOpen())
      .all(),
  );
  openChats = [
    performance.now(),
    new Set(rows.flatMap((r) => [r.thread, r.parent]).filter((t): t is string => Boolean(t))),
  ];
  return openChats[1];
}

// The chat or one of its T3 child threads is running.
export function hasOpenRun(tid: string): boolean {
  return runningChats().has(tid);
}

export function forgetOpenRuns(): void {
  openChats = [-OPEN_FOR, new Set()];
}

// A run of the chat was asked for after `iso`.
export function runAfter(tid: string, iso: string): boolean {
  return read((db) =>
    Boolean(
      db
        .select({ id: Run.runId })
        .from(Run)
        .where(and(eq(Run.threadId, tid), gt(Run.requestedAt, iso)))
        .limit(1)
        .get(),
    ),
  );
}

export function openRunSince(tid: string): string | null {
  return read(
    (db) =>
      db
        .select({ at: Run.requestedAt })
        .from(Run)
        .where(and(eq(Run.threadId, tid), isOpen()))
        .orderBy(asc(Run.requestedAt))
        .limit(1)
        .get()?.at ?? null,
  );
}

export function lastAnswer(tid: string): string {
  return read(
    (db) =>
      db
        .select({ text: textOf(Message.payload) })
        .from(Message)
        .where(and(eq(Message.threadId, tid), eq(Message.role, 'assistant'), eq(Message.streaming, 0)))
        .orderBy(desc(Message.createdAt))
        .limit(1)
        .get()?.text ?? '',
  );
}

// An open question box; a question answered by message just takes the next message.
export function waitingQuestion(tid: string): boolean {
  return read((db) =>
    Boolean(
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
    ),
  );
}

// The chat's latest `error` turn item, as T3 wrote it (JSON), or ''.
export function runError(tid: string): string {
  const payload = read(
    (db) =>
      db
        .select({ payload: TurnItem.payload })
        .from(TurnItem)
        .where(and(eq(TurnItem.threadId, tid), eq(TurnItem.type, 'error')))
        .orderBy(desc(TurnItem.ordinal))
        .limit(1)
        .get()?.payload,
  );
  return payload ? JSON.stringify(payload) : '';
}
