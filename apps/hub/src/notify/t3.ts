// Reading an agent's T3 database (statev2.sqlite, read-only through @agentlab/t3db) for what a ping says and how busy
// the agent is (counts only), and its failed and paused chats for its owner alone.
import {
  epoch,
  field,
  isActive,
  isOpen,
  isSubagent,
  isWorker,
  Message,
  newestOwnerChat,
  readT3,
  Request,
  Run,
  stamp,
  textOf,
  Thread,
  TurnItem,
  type T3,
} from '@agentlab/t3db';
import { and, asc, countDistinct, desc, eq, gt, gte, inArray, isNull, like, not, notInArray, sql } from 'drizzle-orm';
import { limited, limitStops, settled, type Limited } from '@agentlab/t3db/stopped';
import { readFileSync } from 'node:fs';
import { text } from '../shapes.ts';
import { dumps } from '../store/pyjson.ts';
import { short, lastQuestion, plain } from './text.ts';
import type { LiveAsk } from './t3worker.ts';

export type Json = Record<string, unknown>;

export interface AppIds {
  environment: string;
  newest: string;
}

// For an agent whose T3 files the hub may not read (the host agent): how to ask it for its ids; null for the rest.
export type AskIds = (profile: string) => (() => Promise<AppIds>) | null;

// The runs whose restart (the resumer's nudge) the agent's owner cancelled, from its Accounts app.
export type CancelledOf = (profile: string) => Promise<string[]>;

export class T3Files {
  private readonly template: string; // tests: '<folder>/{id}/...'
  private readonly agentDir: (id: string) => string;
  private readonly newest = new Map<string, [number, string]>(); // agent -> (when looked up, its newest chat)
  private readonly askIds: AskIds;
  private readonly asked = new Map<string, [number, AppIds]>(); // agent -> (when answered, its ids)
  private readonly asking = new Set<string>();
  private readonly lives = new Map<string, [number, LiveRead]>(); // agent -> (when read, how busy it was)
  private readonly reading = new Set<string>();
  private readonly cancelledOf: CancelledOf;
  private readonly cancels = new Map<string, [number, ReadonlySet<string>]>(); // agent -> (when asked, cancelled runs)
  private readonly cancelling = new Set<string>();

  constructor(
    template: string,
    agentDir: (id: string) => string,
    askIds: AskIds = () => null,
    cancelledOf: CancelledOf = () => Promise.resolve([]),
  ) {
    this.template = template;
    this.agentDir = agentDir;
    this.askIds = askIds;
    this.cancelledOf = cancelledOf;
  }

  // The agent's cancelled restarts as last asked, asked again behind the answer once NEWEST_TTL s old (the first look
  // has none yet); an Accounts app that can't answer keeps the last answer.
  cancelled(profile: string): ReadonlySet<string> {
    const kept = this.cancels.get(profile);
    if ((!kept || performance.now() - kept[0] >= NEWEST_TTL * 1000) && !this.cancelling.has(profile)) {
      this.cancelling.add(profile);
      void this.cancelledOf(profile)
        .then(
          (runs) => {
            this.keepCancelled(profile, runs);
          },
          () => undefined,
        )
        .finally(() => this.cancelling.delete(profile));
    }
    return kept?.[1] ?? new Set();
  }

  // A fresh answer: the hub just read the nudges, or cancelled or restored one.
  keepCancelled(profile: string, runs: Iterable<string>): void {
    this.cancels.set(profile, [performance.now(), new Set(runs)]);
  }

  // The asked agent's last answer, asked again behind it once NEWEST_TTL s old (the first look has none yet).
  private remoteIds(profile: string, ask: () => Promise<AppIds>): AppIds | undefined {
    const kept = this.asked.get(profile);
    if ((!kept || performance.now() - kept[0] >= NEWEST_TTL * 1000) && !this.asking.has(profile)) {
      this.asking.add(profile);
      void ask()
        .then(
          (ids) => {
            this.asked.set(profile, [performance.now(), ids]);
          },
          () => undefined,
        )
        .finally(() => this.asking.delete(profile));
    }
    return kept?.[1];
  }

  private environment(profile: string): string {
    const ask = this.askIds(profile);
    if (ask) return this.remoteIds(profile, ask)?.environment ?? '';
    try {
      return readFileSync(`${this.userdata(profile)}/environment-id`, 'utf8').trim();
    } catch {
      return '';
    }
  }

  userdata(profile: string): string {
    if (this.template) return this.template.replaceAll('{id}', profile);
    return `${this.agentDir(profile)}/home/.t3/userdata`;
  }

  db(profile: string): string {
    return `${this.userdata(profile)}/statev2.sqlite`;
  }

  read<T>(profile: string, read: (db: T3) => T): T {
    return readT3(this.db(profile), read);
  }

  // A t3code:// link that opens this chat in the T3 iPhone app ('' until the app is paired).
  threadLink(profile: string, tid: string): string {
    const env = this.environment(profile);
    return env ? `t3code://threads/${encodeURIComponent(env)}/${encodeURIComponent(tid)}` : '';
  }

  // Link to the agent's most recent owner-started chat, or '' (looked up at most every NEWEST_TTL s).
  newestChatLink(profile: string): string {
    const ask = this.askIds(profile);
    if (ask) {
      const newest = this.remoteIds(profile, ask)?.newest ?? '';
      return newest ? this.threadLink(profile, newest) : '';
    }
    const kept = this.newest.get(profile);
    let tid = kept?.[1] ?? '';
    if (!kept || performance.now() - kept[0] >= NEWEST_TTL * 1000) {
      try {
        tid = this.read(profile, newestOwnerChat);
      } catch {
        return '';
      }
      if (tid) this.newest.set(profile, [performance.now(), tid]); // no chat yet is asked again: the first shows at once
    }
    return tid ? this.threadLink(profile, tid) : '';
  }

  // How busy the agent is (readLive): read here the first time, then at most LIVE_FRESH ms old, read again on the
  // reader thread behind the answer, so a request never waits on T3's large database.
  live(profile: string): Live {
    const kept = this.lives.get(profile);
    if (!kept) {
      const out = this.readLive(profile);
      this.lives.set(profile, [performance.now(), out]);
      return counted(out, this.cancelled(profile));
    }
    if (performance.now() - kept[0] >= LIVE_FRESH && !this.reading.has(profile)) {
      this.reading.add(profile);
      void liveOffLoop(this.db(profile))
        .then(
          (out) => {
            this.lives.set(profile, [performance.now(), out]);
          },
          () => undefined,
        )
        .finally(() => this.reading.delete(profile));
    }
    return counted(kept[1], this.cancelled(profile));
  }

  private readLive(profile: string): LiveRead {
    try {
      return this.read(profile, (db) => readLive(db));
    } catch {
      // no database yet (an agent that never ran T3), or T3 holds a lock past the timeout
      return { ...NO_LIVE, paused: [] };
    }
  }

  // The chats a usage limit paused (pausedChats), but those whose restart the owner cancelled; for the agent's owner.
  paused(profile: string, cancelled: ReadonlySet<string> = this.cancelled(profile)): PausedChat[] {
    try {
      return this.read(profile, (db) => pausedChats(db)).filter((c) => !cancelled.has(c.run));
    } catch {
      return [];
    }
  }

  // The chats that failed in the last hours (failedChats), for the agent's owner; none when T3 can't be read.
  failed(profile: string): FailedChat[] {
    try {
      return this.read(profile, (db) => failedChats(db));
    } catch {
      return [];
    }
  }

  // The chats running now and those asking something (workingChats, askingChats), for the agent's owner alone.
  chats(profile: string): { working: WorkingChat[]; asking: AskingChat[] } {
    try {
      return this.read(profile, (db) => ({ working: workingChats(db), asking: askingChats(db) }));
    } catch {
      return { working: [], asking: [] };
    }
  }
}

// A chat with a run going now.
export interface WorkingChat {
  thread: string;
  title: string;
  since: number; // when its run was asked for (epoch s)
  background: boolean; // started through T3's API, e.g. a companion's review
}

// The chats behind Live.running and Live.background, the longest running first.
export function workingChats(db: T3): WorkingChat[] {
  const rows = db
    .select({
      thread: Thread.threadId,
      title: Thread.title,
      at: sql<string | null>`min(${Run.requestedAt})`,
      worker: sql<number>`${isWorker()}`,
    })
    .from(Run)
    .innerJoin(Thread, eq(Thread.threadId, Run.threadId))
    .where(and(isActive(), isNull(Thread.deletedAt), not(isSubagent())))
    .groupBy(Thread.threadId)
    .all();
  return rows
    .map((r) => ({ thread: r.thread, title: r.title ?? '', since: epoch(r.at), background: Boolean(r.worker) }))
    .toSorted((a, b) => a.since - b.since);
}

// A question or approval a chat waits on, in a line.
export interface AskingChat {
  thread: string;
  title: string;
  kind: 'question' | 'approval';
  text: string;
  at: number; // epoch s
}

// The requests behind Live.waiting, one per chat (its newest), newest first.
export function askingChats(db: T3): AskingChat[] {
  const rows = db
    .select({
      rqid: Request.runtimeRequestId,
      thread: Request.threadId,
      kind: Request.kind,
      at: Request.createdAt,
      title: Thread.title,
    })
    .from(Request)
    .innerJoin(Thread, eq(Thread.threadId, Request.threadId))
    .where(and(eq(Request.status, 'pending'), isNull(Thread.deletedAt)))
    .orderBy(desc(Request.createdAt))
    .all();
  const items = requestItems(db, new Set(rows.map((r) => r.thread)));
  const seen = new Set<string>();
  return rows.flatMap((r): AskingChat[] => {
    if (seen.has(r.thread)) return [];
    seen.add(r.thread);
    const item = requestItem(items.get(r.thread) ?? [], r.rqid);
    const question = r.kind === 'user_input';
    const [head, detail] = question ? describeQuestion(item) : describeApproval(item);
    const text = short(plain((question ? head : detail).split('\n')[0] ?? ''), 140);
    return [
      { thread: r.thread, title: r.title ?? '', kind: question ? 'question' : 'approval', text, at: epoch(r.at) },
    ];
  });
}

// The runs of these nudges whose restart the owner cancelled.
export const cancelledRuns = (nudges: readonly { run: string; state: string }[]): string[] =>
  nudges.filter((n) => n.state === 'cancelled').map((n) => n.run);

// What readLive reads: the counts, with the paused chats' runs so the owner's cancelled restarts can be left out.
export interface LiveRead extends Live {
  paused: { run: string; resets_at: number | null }[];
}

// The live counts without the paused chats whose restart the owner cancelled: nobody continues those.
export function counted({ paused, ...live }: LiveRead, cancelled: ReadonlySet<string>): Live {
  const left = paused.filter((p) => !cancelled.has(p.run));
  const resets = left.flatMap((p) => (p.resets_at === null ? [] : [p.resets_at]));
  return { ...live, limited: left.length, resumesAt: resets.length ? Math.min(...resets) : null };
}

const NO_LIVE: Live = {
  running: 0,
  background: 0,
  waiting: 0,
  done: 0,
  failed: 0,
  recovered: 0,
  limited: 0,
  resumesAt: null,
};
export const LIVE_FRESH = 2_000; // ms

type LiveAnswer = { id: number; ok: true; live: LiveRead } | { id: number; ok: false; error: string };

let reader: Worker | null = null;
let asks = 0;
const waiting = new Map<number, (a: LiveAnswer) => void>();

// The T3 reader thread (t3worker.ts), started on first use; one that crashed fails what waited on it and is replaced.
function readerThread(): Worker {
  if (reader) return reader;
  const w = new Worker(new URL('t3worker.ts', import.meta.url).href);
  w.unref(); // it never keeps the hub (or a test run) alive
  w.onmessage = (event: MessageEvent<LiveAnswer>) => {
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

// readLive of the database at `path` on the reader thread.
async function liveOffLoop(path: string): Promise<LiveRead> {
  const ask: LiveAsk = { id: ++asks, path };
  const a = await new Promise<LiveAnswer>((resolve) => {
    waiting.set(ask.id, resolve);
    readerThread().postMessage(ask);
  });
  if (!a.ok) throw new Error(a.error);
  return a.live;
}

// How busy the agent is, as counts only: chats running (the owner's, and background ones such as a companion's),
// waiting on an answer, finished or failed in the last hours, and paused by a usage limit (a limit stop is no
// failure: the resumer continues it). Subagents don't count as chats of their own.
export function readLive(db: T3, at = Date.now() / 1000): LiveRead {
  const out: Live = { ...NO_LIVE };
  const cutoff = stamp(at - RECENT_S);
  const worker = sql<number>`${isWorker()}`;
  const active = db
    .select({ worker, n: countDistinct(Thread.threadId) })
    .from(Run)
    .innerJoin(Thread, eq(Thread.threadId, Run.threadId))
    .where(and(isActive(), isNull(Thread.deletedAt), not(isSubagent())))
    .groupBy(worker)
    .all();
  for (const { worker: background, n } of active) {
    if (background) out.background += n;
    else out.running += n;
  }
  const waiting = db
    .select({ n: countDistinct(Request.threadId) })
    .from(Request)
    .innerJoin(Thread, eq(Thread.threadId, Request.threadId))
    .where(and(eq(Request.status, 'pending'), isNull(Thread.deletedAt)))
    .get();
  out.waiting = waiting?.n ?? 0;
  const recent = and(gt(Run.completedAt, cutoff), isNull(Thread.deletedAt), not(isSubagent()));
  const done = db
    .select({ n: countDistinct(Thread.threadId) })
    .from(Run)
    .innerJoin(Thread, eq(Thread.threadId, Run.threadId))
    .where(and(recent, eq(Run.status, 'completed')))
    .get();
  out.done = done?.n ?? 0;
  const failed = failedRuns(db, cutoff);
  const since = sinceFailing(db, failed);
  out.failed = failed.length;
  out.recovered = [...since.values()].filter((s) => s === 'recovered').length;
  const paused = pausedChats(db, at).map((p) => ({ run: p.run, resets_at: p.resets_at }));
  return { ...counted({ ...out, paused }, new Set()), paused };
}

// A chat a usage limit paused, as Live.limited counts it.
export interface PausedChat extends Limited {
  background: boolean; // started through T3's API, e.g. a companion's review
}

// The chats behind Live.limited, newest stop first: a subagent's folds into its lead's, and a settled chat (marked
// settled in T3, written in since) is continued by nobody, so both are left out.
export function pausedChats(db: T3, at = Date.now() / 1000): PausedChat[] {
  const stopped = limited(db, at);
  if (!stopped.length) return [];
  const done = settled(
    db,
    stopped.map((p) => p.run),
  );
  const paused = stopped.filter((p) => !done[p.run]);
  if (!paused.length) return [];
  const kinds = db
    .select({ thread: Thread.threadId, subagent: sql<number>`${isSubagent()}`, worker: sql<number>`${isWorker()}` })
    .from(Thread)
    .where(
      inArray(
        Thread.threadId,
        paused.map((p) => p.thread),
      ),
    )
    .all();
  const kind = new Map(kinds.map((k) => [k.thread, k]));
  return paused
    .filter((p) => !kind.get(p.thread)?.subagent)
    .map((p) => ({ ...p, background: Boolean(kind.get(p.thread)?.worker) }))
    .toSorted((a, b) => b.stopped - a.stopped);
}

interface FailedRun {
  run: string;
  thread: string;
  status: string | null;
  done: string | null;
  title: string | null;
  worker: number;
}

// Each chat's newest run that failed since `cutoff`, newest first; a usage-limit stop is no failure.
function failedRuns(db: T3, cutoff: string): FailedRun[] {
  const rows = db
    .select({
      run: Run.runId,
      thread: Run.threadId,
      status: Run.status,
      done: Run.completedAt,
      title: Thread.title,
      worker: sql<number>`${isWorker()}`,
    })
    .from(Run)
    .innerJoin(Thread, eq(Thread.threadId, Run.threadId))
    .where(and(gt(Run.completedAt, cutoff), isNull(Thread.deletedAt), not(isSubagent()), eq(Run.status, 'failed')))
    .orderBy(desc(Run.completedAt))
    .all();
  const stops = limitStops(db, rows);
  const seen = new Set<string>();
  return rows.filter((r) => {
    if (stops.get(r.run)?.[0] || seen.has(r.thread)) return false;
    seen.add(r.thread);
    return true;
  });
}

export type SinceFailing = 'failed' | 'working' | 'recovered';

// What each failed chat did after its failure: working again now, finished a run since, or nothing yet.
function sinceFailing(db: T3, failed: readonly FailedRun[]): Map<string, SinceFailing> {
  const out = new Map<string, SinceFailing>(failed.map((r) => [r.thread, 'failed']));
  if (!failed.length) return out;
  const threads = [...out.keys()];
  const later = db
    .select({ thread: Run.threadId, status: Run.status, done: Run.completedAt, active: sql<number>`${isActive()}` })
    .from(Run)
    .where(inArray(Run.threadId, threads))
    .all();
  const failedAt = new Map(failed.map((r) => [r.thread, r.done ?? '']));
  for (const r of later) {
    if (r.active) out.set(r.thread, 'working');
    else if (
      r.status === 'completed' &&
      (r.done ?? '') > (failedAt.get(r.thread) ?? '') &&
      out.get(r.thread) !== 'working'
    )
      out.set(r.thread, 'recovered');
  }
  return out;
}

// A chat that failed in the last hours: what it is, when and why it failed, and whether it has worked since.
export interface FailedChat {
  thread: string;
  title: string;
  at: number; // epoch seconds
  reason: string;
  background: boolean; // started through T3's API, e.g. a companion's review
  since: SinceFailing;
}

// The chats behind Live.failed, newest failure first.
export function failedChats(db: T3, at = Date.now() / 1000): FailedChat[] {
  const failed = failedRuns(db, stamp(at - RECENT_S));
  if (!failed.length) return [];
  const since = sinceFailing(db, failed);
  const runs = new Set(failed.map((r) => r.run));
  const errors = runErrors(db, new Set(failed.map((r) => r.thread)), runs);
  const said = lastTexts(db, runs);
  return failed.map((r) => ({
    thread: r.thread,
    title: r.title ?? '',
    at: epoch(r.done),
    reason: errorReason(errors.get(r.run)) || short(plain(said.get(r.run)), 200) || 'It stopped with an error.',
    background: Boolean(r.worker),
    since: since.get(r.thread) ?? 'failed',
  }));
}

// The words of a T3 `error` turn item: its failure's message, else its own message or title.
function errorReason(item: Json | undefined): string {
  if (!item) return '';
  const failure = item['failure'];
  const f = typeof failure === 'object' && failure !== null ? (failure as Json) : {};
  const words = [f['message'], item['message'], item['title']].find((w) => typeof w === 'string' && w.trim());
  return typeof words === 'string' ? short(plain(words), 200) : '';
}

export const NEWEST_TTL = 10; // s
export const RECENT_S = 6 * 3600;

export interface Live {
  running: number;
  background: number;
  waiting: number;
  done: number;
  failed: number;
  recovered: number; // of the failed, those that finished a run since
  limited: number; // paused by a usage limit until it resets
  resumesAt: number | null; // the soonest reset among them, when one says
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

// The turn item holding a question or approval request's questions and options, from its chat's requestItems.
export function requestItem(items: Json[], rqid: string): Json {
  return items.find((i) => i['requestId'] === rqid) ?? {};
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

export interface WorkerRun {
  projectId: string;
  requestedAt: string;
  going: boolean; // no end time, and not cancelled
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

// (headline, details) of a question: the headline stays short because iOS previews only ~250 characters.
export function describeQuestion(item: Json): [string, string] {
  const qs = (Array.isArray(item['questions']) ? item['questions'] : []) as Json[];
  if (!qs.length) return ['The agent is waiting for your answer.', ''];
  const head: string[] = [];
  qs.forEach((q, n) => {
    const header = q['header'];
    const tag = header !== undefined && header !== null && header !== '' && header !== 'Question' ? text(header) : '';
    const num = qs.length > 1 ? `${n + 1}/${qs.length} ` : '';
    head.push(`${num}${tag ? `${tag}: ` : ''}${lastQuestion(text(q['question']))}`);
    const options = (Array.isArray(q['options']) ? q['options'] : []) as Json[];
    const labels = options
      .map((o) => short(text(o['label']).replace(/\s*\(Recommended\)/g, ' (recommended)'), 40))
      .slice(0, 5);
    head.push(...labels.map((label, i) => `${i + 1}️⃣ ${label}`));
    if (labels.length && q['multiSelect']) head.push('(pick one or more)');
  });
  const lines: string[] = [];
  const context: string[] = [];
  for (const q of qs) {
    const options = (Array.isArray(q['options']) ? q['options'] : []) as Json[];
    options.forEach((o, i) => {
      const desc = text(o['description']);
      if (desc && desc !== o['label']) lines.push(`${String.fromCodePoint(9312 + i)} ${short(desc, 80)}`);
    });
    if (q['multiSelect']) lines.push('(pick one or more)');
    const asked = text(q['question']).replace(/\s+/g, ' ').trim();
    const question = lastQuestion(asked).replace(/…+$/, '');
    const rest = asked.includes(question) ? asked.replace(question, ' ').trim() : '';
    if (rest.length > 3) context.push(rest.replace(/\s+/g, ' '));
  }
  if (context.length) lines.push(`ℹ︎ ${context.join(' ')}`);
  return [head.join('\n'), lines.join('\n')];
}

export function describeApproval(item: Json): [string, string] {
  let what = '';
  for (const k of ['title', 'reason', 'description', 'command', 'input']) {
    const v = item[k];
    if (typeof v === 'string' && v.trim()) {
      what = v;
      break;
    }
    if (typeof v === 'object' && v !== null && (Array.isArray(v) ? v.length : Object.keys(v).length)) {
      what = dumps(v).slice(0, 400);
      break;
    }
  }
  return ['', plain(what) || 'The agent wants permission to continue.'];
}
