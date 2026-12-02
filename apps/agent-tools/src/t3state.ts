// What the host, the updater, the companion's bridge and the limit resumer ask about this agent's T3 chats, read from
// its database through @agentlab/t3db. `agent-t3 <question>` prints the answer as JSON (the host asks through docker
// exec): busy -> boolean; inflight -> [[run id, thread id]]; worktrees, worktrees-of -> {path: finished at | null};
// limited -> [Limited].
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { and, eq, gte, inArray, isNotNull, isNull, ne, notInArray, sql } from 'drizzle-orm';
import {
  epoch,
  field,
  inProgress,
  isOpen,
  parentOf,
  readT3,
  Run,
  SETTLED,
  stamp,
  Thread,
  TurnItem,
  type T3,
} from '@agentlab/t3db';
import { fromRun } from '@agentlab/t3db/limits';

export const DB = join(homedir(), '.t3', 'userdata', 'statev2.sqlite');
export const QUESTIONS = ['busy', 'inflight', 'worktrees', 'worktrees-of', 'limited'] as const;
export type Question = (typeof QUESTIONS)[number];

// Any run in progress: no end time and no finished status.
export function busy(db: T3): boolean {
  return db.select({ id: Run.runId }).from(Run).where(inProgress()).limit(1).get() !== undefined;
}

// [run id, thread id] of every run without a finished status, ended or not.
export function inflight(db: T3): [string, string][] {
  return db
    .select({ run: Run.runId, thread: Run.threadId })
    .from(Run)
    .where(notInArray(Run.status, SETTLED))
    .all()
    .map((r) => [r.run, r.thread]);
}

// A chat a usage limit stopped, with nothing run in it since.
export interface Limited {
  thread: string;
  title: string;
  run: string; // the stopped run: one "continue" per stopped run
  stopped: number; // epoch seconds
  resets_at: number | null; // null when nothing says
}

export const RECENT_S = 24 * 3600; // an older stop is left alone: someone has seen it by now

// Chats whose latest finished run a usage limit stopped within `recent`, with no run going since (a queued run that
// never started, which T3 keeps behind a paused turn, does not count), not archived or deleted. Two queries: the
// runs, then their error items and words.
export function limited(db: T3, now: number, recent: number = RECENT_S): Limited[] {
  const since = stamp(now - recent);
  const ranked = db
    .select({
      run: Run.runId,
      thread: Run.threadId,
      status: Run.status,
      done: Run.completedAt,
      rn: sql<number>`row_number() over (partition by ${Run.threadId} order by ${Run.completedAt} desc)`.as('rn'),
    })
    .from(Run)
    .where(isNotNull(Run.completedAt))
    .as('ranked');
  const going = db
    .select({ thread: Run.threadId })
    .from(Run)
    .where(and(inProgress(), ne(Run.status, 'queued')));
  const rows = db
    .select({ run: ranked.run, thread: ranked.thread, status: ranked.status, done: ranked.done, title: Thread.title })
    .from(ranked)
    .innerJoin(Thread, eq(Thread.threadId, ranked.thread))
    .where(
      and(
        eq(ranked.rn, 1),
        inArray(ranked.status, ['failed', 'completed']),
        gte(ranked.done, since),
        notInArray(ranked.thread, going),
        isNull(Thread.deletedAt),
        isNull(field(Thread.payload, 'archivedAt')),
      ),
    )
    .all();
  if (!rows.length) return [];
  const errors = new Map<string, string>();
  const said = new Map<string, string[]>(rows.map((r) => [r.run, []]));
  const runOf = field(TurnItem.payload, 'runId');
  const items = db
    .select({ run: runOf, type: TurnItem.type, payload: TurnItem.payload })
    .from(TurnItem)
    .where(
      and(
        inArray(TurnItem.threadId, [...new Set(rows.map((r) => r.thread))]),
        inArray(TurnItem.type, ['error', 'assistant_message']),
        inArray(
          runOf,
          rows.map((r) => r.run),
        ),
      ),
    )
    .orderBy(TurnItem.ordinal)
    .all();
  for (const item of items) {
    if (item.run === null) continue;
    if (item.type === 'error') errors.set(item.run, JSON.stringify(item.payload));
    else {
      const text = item.payload['text'];
      said.get(item.run)?.push(typeof text === 'string' ? text : '');
    }
  }
  const out: Limited[] = [];
  for (const r of rows) {
    const stopped = epoch(r.done);
    const [hit, resets] = fromRun(
      r.status === 'failed' ? (errors.get(r.run) ?? '') : '',
      said.get(r.run) ?? [],
      stopped,
    );
    if (hit) out.push({ thread: r.thread, title: r.title ?? '', run: r.run, stopped, resets_at: resets });
  }
  return out;
}

export const PAUSED_S = 7 * 24 * 3600; // a chat a usage limit stopped this recently still has work to go back to

export type Worktrees = Record<string, number | null>;

// Per worktree path its chats use: when the last of them finished, or null while one is still live. A path goes
// from finished (the latest end wins) to live and stays live: one live chat keeps the worktree. `paused`: chats a
// usage limit stopped (limited), live too: their last run ended, but they go on after the reset.
export function worktrees(db: T3, paused: ReadonlySet<string> = new Set()): Worktrees {
  const turns = db
    .select({
      thread: Run.threadId,
      last: sql<string | null>`max(${Run.completedAt})`,
      unfinished: sql<number>`count(*) filter (where ${isOpen()})`,
    })
    .from(Run)
    .groupBy(Run.threadId)
    .all();
  const running = new Set<string>();
  const lastTurn = new Map<string, string | null>();
  for (const t of turns) {
    lastTurn.set(t.thread, t.last);
    if (t.unfinished) running.add(t.thread);
  }
  const doneSince: Worktrees = {};
  const threads = db
    .select({ thread: Thread.threadId, payload: Thread.payload, deleted: Thread.deletedAt })
    .from(Thread)
    .all();
  for (const { thread, payload, deleted } of threads) {
    const wt = payload['worktreePath'];
    if (typeof wt !== 'string' || !wt) continue;
    const settled = epoch(payload['settledAt']);
    const unsettled = epoch(payload['unsettledAt']);
    // chats T3 never settles (delegate_task children) count from their last finished turn
    const ended =
      epoch(deleted ?? payload['deletedAt']) ||
      epoch(payload['archivedAt']) ||
      (settled > unsettled ? settled : 0) ||
      (!settled && !unsettled ? epoch(lastTurn.get(thread) ?? payload['updatedAt']) : 0);
    const before = wt in doneSince ? doneSince[wt] : 0;
    if (running.has(thread) || paused.has(thread) || !ended) doneSince[wt] = null;
    else if (before !== null && before !== undefined) doneSince[wt] = Math.max(before, ended);
  }
  return doneSince;
}

// The chats a usage limit stopped within PAUSED_S.
function pausedChats(db: T3, now: number): Set<string> {
  return new Set(limited(db, now, PAUSED_S).map((x) => x.thread));
}

// worktrees(), only for the worktrees a chat and its workers (at any depth) use.
export function chatWorktrees(db: T3, thread: string, now: number = Date.now() / 1000): Worktrees {
  const chats = new Set([thread]);
  let fresh = [thread];
  while (fresh.length) {
    const found = db
      .select({ thread: Thread.threadId })
      .from(Thread)
      .where(inArray(parentOf(Thread.payload), fresh))
      .all();
    fresh = found.map((r) => r.thread).filter((t) => !chats.has(t));
    for (const t of fresh) chats.add(t);
  }
  const paths = new Set(
    db
      .select({ payload: Thread.payload })
      .from(Thread)
      .where(inArray(Thread.threadId, [...chats]))
      .all()
      .map((r) => r.payload['worktreePath']),
  );
  const all = worktrees(db, pausedChats(db, now));
  return Object.fromEntries(Object.entries(all).filter(([wt]) => paths.has(wt)));
}

export type Answer = boolean | [string, string][] | Worktrees | Limited[] | null;

// The answer to one question; no database yet means no chats (worktrees: null, nothing known).
export function answer(question: Question, path: string = DB, thread = '', now: number = Date.now() / 1000): Answer {
  if (!existsSync(path)) {
    if (question === 'busy') return false;
    return question === 'inflight' || question === 'limited' ? [] : null;
  }
  return readT3(path, (db): Answer => {
    switch (question) {
      case 'busy':
        return busy(db);
      case 'inflight':
        return inflight(db);
      case 'limited':
        return limited(db, now);
      case 'worktrees-of':
        return chatWorktrees(db, thread, now);
      case 'worktrees':
        return worktrees(db, pausedChats(db, now));
    }
  });
}

export const USAGE = 'usage: agent-t3 busy | inflight | worktrees | worktrees-of <thread id> | limited';

export interface Out {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

// agent-t3's command line -> its exit code: 2 for a wrong question, 1 for an unreadable database.
export function main(argv: readonly string[], out: Out, path: string = DB): number {
  const [question = '', ...rest] = argv;
  const known = (QUESTIONS as readonly string[]).includes(question);
  if (!known || rest.length !== (question === 'worktrees-of' ? 1 : 0)) {
    out.stderr(`${USAGE}\n`);
    return 2;
  }
  let got: Answer;
  try {
    got = answer(question as Question, path, rest[0] ?? '');
  } catch (error) {
    out.stderr(`agent-t3: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  out.stdout(`${JSON.stringify(got)}\n`);
  return 0;
}
