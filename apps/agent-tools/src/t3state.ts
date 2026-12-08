// What the host, the updater, the companion's bridge and the limit resumer ask about this agent's T3 chats, read from
// its database through @agentlab/t3/db. `agent-t3 <question>` prints the answer as JSON (the host asks through docker
// exec): busy -> boolean; inflight -> [[run id, thread id]]; worktrees, worktrees-of -> {path: finished at | null};
// limited -> [Limited]; settled <run id>... -> {run id: why its chat is settled}.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { inArray, notInArray, sql } from 'drizzle-orm';
import { epoch, inProgress, isOpen, parentOf, readT3, Run, SETTLED, Thread, type T3 } from '@agentlab/t3/db';
import { limited, settled, SETTLED_BY, type Limited } from '@agentlab/t3/db/stopped';

export { limited, settled, type Limited };

export const DB = join(homedir(), '.t3', 'userdata', 'statev2.sqlite');
export const QUESTIONS = ['busy', 'inflight', 'worktrees', 'worktrees-of', 'limited', 'settled'] as const;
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

export type Answer = boolean | [string, string][] | Worktrees | Limited[] | Record<string, string> | null;

// The answer to one question (args: worktrees-of's thread id, settled's run ids); no database yet means no chats
// (worktrees: null, nothing known; settled: every run is gone).
export function answer(
  question: Question,
  path: string = DB,
  args: readonly string[] = [],
  now: number = Date.now() / 1000,
): Answer {
  if (!existsSync(path)) {
    if (question === 'busy') return false;
    if (question === 'settled') return Object.fromEntries(args.map((run) => [run, SETTLED_BY.deleted]));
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
      case 'settled':
        return settled(db, args);
      case 'worktrees-of':
        return chatWorktrees(db, args[0] ?? '', now);
      case 'worktrees':
        return worktrees(db, pausedChats(db, now));
    }
  });
}

export const USAGE =
  'usage: agent-t3 busy | inflight | worktrees | worktrees-of <thread id> | limited | settled <run id>...';

// How many arguments each question takes: [fewest, most].
const ARGS: Record<Question, [number, number]> = {
  busy: [0, 0],
  inflight: [0, 0],
  worktrees: [0, 0],
  'worktrees-of': [1, 1],
  limited: [0, 0],
  settled: [1, Infinity],
};

export interface Out {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

// agent-t3's command line -> its exit code: 2 for a wrong question, 1 for an unreadable database.
export function main(argv: readonly string[], out: Out, path: string = DB): number {
  const [question = '', ...rest] = argv;
  const known = (QUESTIONS as readonly string[]).includes(question);
  const [fewest, most] = known ? ARGS[question as Question] : [0, -1];
  if (rest.length < fewest || rest.length > most) {
    out.stderr(`${USAGE}\n`);
    return 2;
  }
  let got: Answer;
  try {
    got = answer(question as Question, path, rest);
  } catch (error) {
    out.stderr(`agent-t3: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  out.stdout(`${JSON.stringify(got)}\n`);
  return 0;
}
