// The agent's T3: actions through the Accounts bridge (contracts' `bridge`, keyed by agent-key.txt), progress read
// from its database (read-only, @agentlab/t3db).
import { existsSync, readFileSync } from 'node:fs';
import { CallError, client, type Client } from '@agentlab/contracts';
import { bridge, health, KEY_HEADER, MAX_TRIAGE } from '@agentlab/contracts/bridge';
import {
  Message,
  Request,
  Run,
  TurnItem,
  answeredByMessage,
  epoch,
  isOpen,
  readT3,
  textOf,
  type T3,
} from '@agentlab/t3db';
import { settled } from '@agentlab/t3db/stopped';
import { and, asc, desc, eq, gt, inArray, not, sql } from 'drizzle-orm';
import { BRIDGE, ID, T3 as T3_DIR, log, secret } from './config.ts';
import { batchKey, openChatsIn, runErrorIn, snapshotIn, type Batch, type Snapshot } from './t3reads.ts';
import type { Ask } from './t3worker.ts';
import { say } from '@agentlab/chat-adapters/when';

export { subagentBusy, type Snapshot } from './t3reads.ts';

// refused: the agent says the chat isn't this companion's (403), so trying again never helps
export type Reply = { ok: true; delivery?: string } | { ok: false; error: string; refused?: boolean };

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
  login = [-LOGIN_FOR, null];
}

function why(error: unknown): string {
  if (error instanceof CallError) return error.message;
  return error instanceof Error ? error.message : String(error);
}

function failed(error: unknown): Reply {
  return error instanceof CallError && error.status === 403
    ? { ok: false, error: why(error), refused: true }
    : { ok: false, error: why(error) };
}

async function done(fn: () => Promise<unknown>): Promise<Reply> {
  try {
    await fn();
    return { ok: true };
  } catch (error) {
    return failed(error);
  }
}

export function errorText(res: Reply): string {
  return res.ok ? '' : res.error.slice(0, 300);
}

export function dbPath(): string {
  return `${T3_DIR}/statev2.sqlite`;
}

// When the running T3 server started, from its runtime file (epoch s, 0 when it says none).
export function serverStarted(): number {
  try {
    const runtime: unknown = JSON.parse(readFileSync(`${T3_DIR}/server-runtime.json`, 'utf8'));
    const at = typeof runtime === 'object' && runtime ? (runtime as Record<string, unknown>)['startedAt'] : null;
    return epoch(at);
  } catch {
    return 0;
  }
}

function read<R>(fn: (db: T3) => R): R {
  return readT3(dbPath(), fn);
}

const UP_FOR = 2_000; // ms one health check answers for
let up: [number, boolean] = [-UP_FOR, false];

// The agent answers (it is down while its container restarts): one check a poll, not one per task.
export async function agentUp(): Promise<boolean> {
  if (performance.now() - up[0] < UP_FOR) return up[1];
  let ok: boolean;
  try {
    const res = await (fetcher ?? fetch)(BRIDGE + health.path, { signal: AbortSignal.timeout(3000) });
    ok = res.status === 200;
  } catch {
    ok = false;
  }
  up = [performance.now(), ok];
  return ok;
}

const LOGIN_FOR = 30_000; // ms one login read answers for
let login: [number, number | null] = [-LOGIN_FOR, null];

// When the agent's model login was last written (epoch seconds), or null when the agent can't say; asked only while a
// turn waits for sign-in.
export async function loginChangedAt(): Promise<number | null> {
  if (performance.now() - login[0] < LOGIN_FOR) return login[1];
  let at: number | null;
  try {
    at = (await api().login({})).changedAt;
  } catch {
    at = null;
  }
  login = [performance.now(), at];
  return at;
}

// Why a chat waiting out the usage limit will not be started again: its chat settled in T3 (marked settled, archived,
// deleted) or the owner cancelled its restart; '' while it still waits or nobody can say.
export async function pauseClosed(tid: string): Promise<string> {
  let run: string;
  let why: string;
  try {
    [run, why] = read((db): [string, string] => {
      const last = db
        .select({ run: Run.runId })
        .from(Run)
        .where(and(eq(Run.threadId, tid), not(isOpen())))
        .orderBy(desc(Run.completedAt))
        .limit(1)
        .get();
      return last ? [last.run, settled(db, [last.run])[last.run] ?? ''] : ['', ''];
    });
  } catch {
    return '';
  }
  if (why) return why;
  if (!run) return '';
  try {
    return (await api().restarts({ thread: tid })).cancelled.includes(run) ? 'its restart was cancelled' : '';
  } catch {
    return '';
  }
}

// Start a chat (standard: on Sonnet, which hands bigger work to the default model) -> [threadId, error]. requestId
// makes a retried start get the chat the first one opened.
export async function startThread(
  project: string,
  title: string,
  message: string,
  requestId: string,
  tier: 'standard' | 'default' = 'default',
  effort?: 'low' | 'medium' | 'high',
): Promise<[string | null, string]> {
  try {
    const { threadId } = await api().start({
      requestId: requestId.slice(0, 200),
      project,
      title: title.slice(0, 120),
      message,
      companion: ID,
      tier,
      ...(effort ? { effort } : {}),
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
    return failed(error);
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

// One model call on the agent's own provider: the quick model, or Sonnet (`standard`) or Opus (`deep`) with a larger
// prompt; '' when it failed.
export async function triage(
  prompt: string,
  model: 'quick' | 'standard' | 'deep' = 'quick',
  effort?: 'low' | 'medium',
): Promise<{ ok: boolean; text: string; error: string }> {
  try {
    const message = prompt.slice(0, model === 'quick' ? 20_000 : MAX_TRIAGE);
    const { text } = await api().triage({ message, model, ...(effort ? { effort } : {}) });
    return { ok: true, text, error: '' };
  } catch (error) {
    return { ok: false, text: '', error: why(error) };
  }
}

export async function handovers(): Promise<
  { id: string; kind: 'review'; repo: string; number: number; state: 'open' | 'taken' | 'withdrawn' }[]
> {
  return (await api().handovers({})).items;
}

// The companion started on a hand-over: the agent waits for its answer instead of reviewing the PR itself. False when
// the run no longer wants it (withdrawn, or answered already).
export async function takeHandover(id: string): Promise<boolean> {
  return (await api().take({ id })).taken;
}

export async function handBack(input: Parameters<Client<typeof bridge>['handBack']>[0]): Promise<void> {
  await api().handBack(input);
}

// --- the pass's reads, off the event loop ------------------------------------------------------------------------

type Answer = { id: number; ok: true; batch: Batch } | { id: number; ok: false; error: string };

let reader: Worker | null = null;
let asks = 0;
const waiting = new Map<number, (a: Answer) => void>();

// The T3 reader thread (t3worker.ts), started on first use; one that crashed fails what waited on it and is replaced.
function readerThread(): Worker {
  if (reader) return reader;
  const w = new Worker(new URL('t3worker.ts', import.meta.url).href);
  w.unref(); // it never keeps the companion (or a test run) alive
  w.onmessage = (event: MessageEvent<Answer>) => {
    waiting.get(event.data.id)?.(event.data);
    waiting.delete(event.data.id);
  };
  w.onerror = (event: ErrorEvent) => {
    for (const [id, done] of waiting) done({ id, ok: false, error: event.message || 'the T3 reader stopped' });
    waiting.clear();
    if (reader === w) reader = null;
    w.terminate();
  };
  reader = w;
  return w;
}

// readBatch on the reader thread: the event loop waits for nothing while T3's database is slow.
export async function readOffLoop(chats: [string, string][]): Promise<Batch> {
  const ask: Ask = { id: ++asks, path: dbPath(), chats, now: Date.now() / 1000 };
  const a = await new Promise<Answer>((resolve) => {
    waiting.set(ask.id, resolve);
    readerThread().postMessage(ask);
  });
  if (!a.ok) throw new Error(a.error);
  return a.batch;
}

let batch: Batch | null = null;

// Read every chat the pass will look at (thread, since) in one go off the loop; until forgetBatch, snapshot and
// runError answer from it, and the open chats are known. A failed read leaves them reading for themselves.
export async function prefetch(chats: [string, string][]): Promise<void> {
  batch = null;
  if (!existsSync(dbPath())) return; // T3 has not started yet
  try {
    const got = await readOffLoop(chats);
    batch = got;
    openChats = [performance.now(), new Set(got.open)];
  } catch (error) {
    log.warn('T3 read failed:', error instanceof Error ? error.message : String(error));
  }
}

export function forgetBatch(): void {
  batch = null;
}

export function snapshot(tid: string, sinceIso: string): Snapshot {
  return batch?.snapshots[batchKey(tid, sinceIso)] ?? read((db) => snapshotIn(db, tid, sinceIso, Date.now() / 1000));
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
  return rows.toReversed().map((r) => [local(r.at), (r.text ?? '').split(/\s+/).filter(Boolean).join(' ')]);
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
  openChats = [performance.now(), new Set(read(openChatsIn))];
  return openChats[1];
}

// The chat or one of its T3 child threads is running.
export function hasOpenRun(tid: string): boolean {
  return runningChats().has(tid);
}

export function forgetOpenRuns(): void {
  openChats = [-OPEN_FOR, new Set()];
}

export const SETTLE_WAIT_S = 20; // how long a stopped chat is read for before it counts as still running

// After a stop: whether T3's database shows the chat and its child chats with no open run within waitS (read each
// second, never assumed from the stop's answer).
export async function settles(tid: string, waitS = SETTLE_WAIT_S): Promise<boolean> {
  const until = performance.now() + waitS * 1000;
  for (;;) {
    forgetOpenRuns();
    if (!hasOpenRun(tid)) return true;
    if (performance.now() >= until) return false;
    await Bun.sleep(1000);
  }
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
  return batch?.errors[tid] ?? read((db) => runErrorIn(db, tid));
}
