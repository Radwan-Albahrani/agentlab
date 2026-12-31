// The chats a usage limit stopped, read from T3's database: the resumer's list of chats to say "continue" to, and the
// hub's way to tell a limit stop from a real failure.
import { and, eq, gte, inArray, isNotNull, isNull, ne, notInArray, sql, type SQL } from 'drizzle-orm';
import { Effect } from 'effect';
import { networkError } from '@agentlab/platform/io/online';
import { HOUR_MS } from '@agentlab/platform/utils/time';
import { passing, type Passing } from '@agentlab/core/passing';
import {
  endedSince,
  epochMs,
  field,
  inProgress,
  parentOf,
  query,
  stamp,
  typedInT3,
  type T3,
  type T3DbError,
} from './index.ts';
import { fromRun, NOTICE, type Hit } from './limits.ts';
import { Message, Run, Thread, TurnItem } from './schema.ts';

// A chat a usage limit stopped, with nothing run in it since.
export interface Limited {
  thread: string;
  title: string;
  run: string; // the stopped run: one "continue" per stopped run
  stopped: number; // epoch ms
  resets_at: number | null; // null when nothing says
}

// A chat stopped by something that clears by itself: a usage limit, a busy model, an expired sign-in, or a call that
// never got an answer ('offline': the internet, or the provider's side).
export interface Stop extends Limited {
  why: 'limit' | 'offline' | Passing;
  helpers?: string[] | undefined; // offline: its helper chats the same cut stopped, with nothing run in them since
}

// A helper cut this long before its lead's own cut was cut by another, which its lead has heard of.
const SAME_CUT_MS = HOUR_MS;

export interface EndedRun {
  run: string;
  thread: string;
  status: string | null;
  done: string | null; // T3's completedAt
}

export const RECENT_MS = 24 * HOUR_MS; // an older stop is left alone: someone has seen it by now

// {run: [hit, reset]} for these ended runs: whether a usage limit stopped each, read from its error items and words.
export function limitStops(db: T3, runs: readonly EndedRun[]): Effect.Effect<Map<string, Hit>, T3DbError> {
  return Effect.gen(function* limitStops() {
    const out = new Map<string, Hit>();
    const errors = new Map<string, string>();
    const failed = runs.filter((r) => r.status === 'failed');
    const said = yield* lastNotices(
      db,
      runs.filter((r) => r.status !== 'failed'),
    );
    for (const item of yield* wordsOf(db, failed)) {
      if (item.run === null) continue;
      if (item.type === 'error') errors.set(item.run, JSON.stringify(item.payload));
      else {
        const text = item.payload['text'];
        said.set(item.run, [...(said.get(item.run) ?? []), typeof text === 'string' ? text : '']);
      }
    }
    for (const r of runs) out.set(r.run, fromRun(errors.get(r.run) ?? '', said.get(r.run) ?? [], epochMs(r.done)));
    return out;
  });
}

const threadsOf = (runs: readonly EndedRun[]) => [...new Set(runs.map((r) => r.thread))];

// The error items and words of these runs, oldest first.
const wordsOf = (db: T3, runs: readonly EndedRun[]) =>
  Effect.gen(function* wordsOf() {
    if (!runs.length) return [];
    const runOf = field(TurnItem.payload, 'runId');
    const ids = runs.map((r) => r.run);
    return yield* query(() =>
      db
        .select({ run: runOf, type: TurnItem.type, payload: TurnItem.payload })
        .from(TurnItem)
        .where(
          and(
            inArray(TurnItem.threadId, threadsOf(runs)),
            inArray(TurnItem.type, ['error', 'assistant_message']),
            inArray(runOf, ids),
          ),
        )
        .orderBy(TurnItem.ordinal)
        .all(),
    );
  });

// {run: [its last words]} for those of these runs whose last words are short enough to be a limit's notice: a run that
// did not fail is judged by them alone. They are found on T3's index of a chat's conversation (its condition written
// out as T3 has it; the + keeps the other indexes out), so no other message is read.
const lastNotices = (db: T3, runs: readonly EndedRun[]) =>
  Effect.gen(function* lastNotices() {
    if (!runs.length) return new Map<string, string[]>();
    const ids = runs.map((r) => r.run);
    const last = sql`select id from (select rowid as id, max(${TurnItem.ordinal}) from ${TurnItem}
      where ${inArray(TurnItem.threadId, threadsOf(runs))}
        and ${TurnItem.type} not in ('command_execution', 'reasoning', 'file_change', 'file_search', 'web_search', 'dynamic_tool')
        and +${TurnItem.type} = 'assistant_message' and +${TurnItem.runId} in ${ids}
      group by ${TurnItem.runId})`;
    const text = field(TurnItem.payload, 'text');
    const rows = yield* query(() =>
      db
        .select({ run: TurnItem.runId, text })
        .from(TurnItem)
        .where(and(sql`${TurnItem}.rowid in (${last})`, sql`length(${text}) <= ${NOTICE}`))
        .all(),
    );
    return new Map(rows.map((r) => [r.run ?? '', [r.text ?? '']]));
  });

// T3's own `worktreeSetupPending`, for one run of the chat joined to it: nothing starts in the chat.
export function setupPending(): SQL {
  return (
    and(
      isNull(field(Run.payload, 'startedAt')),
      sql`${field(Run.payload, 'workspacePreparation.type')} = 'worktree'`,
      isNull(field(Thread.payload, 'worktreePath')),
    ) ?? sql`0`
  );
}

// Chats whose latest finished run a usage limit stopped within `recent`.
export function limited(db: T3, now: number, recent: number = RECENT_MS): Effect.Effect<Limited[], T3DbError> {
  return Effect.map(stops(db, now, recent), (all) =>
    all.flatMap(({ why, ...stop }) => (why === 'limit' ? [stop] : [])),
  );
}

// Why a failed run's error words clear by themselves.
const whyOf = (error: string): Stop['why'] | null => {
  const why = passing(error);
  return why !== 'signin' && networkError(error) ? 'offline' : why;
};

// Chats whose latest finished run a usage limit, a busy model, an expired sign-in or a lost connection stopped within
// `recent`, with no run going since (a queued run that never started, which T3 keeps behind a paused turn, does not
// count), not archived or deleted. A helper's passing failure is its lead's to handle: T3 reports it there, and an
// offline lead's own "continue" names those the same cut stopped (Stop.helpers).
export function stops(db: T3, now: number, recent: number = RECENT_MS): Effect.Effect<Stop[], T3DbError> {
  return Effect.gen(function* stops() {
    const since = stamp(now - recent);
    const rows = yield* query(() => {
      const ranked = db
        .select({
          run: Run.runId,
          thread: Run.threadId,
          status: Run.status,
          done: Run.completedAt,
          rn: sql<number>`row_number() over (partition by ${Run.threadId} order by ${Run.completedAt} desc)`.as('rn'),
        })
        .from(Run)
        // only chats with a run that ended since: the rest are never ranked, so their rows are never read
        .where(
          and(
            isNotNull(Run.completedAt),
            inArray(Run.threadId, db.select({ thread: Run.threadId }).from(Run).where(endedSince(since))),
          ),
        )
        .as('ranked');
      const going = db
        .select({ thread: Run.threadId })
        .from(Run)
        .where(and(inProgress(), ne(Run.status, 'queued')));
      // a "continue" can't start where the worktree setup failed: those are retried instead (setups.ts)
      const unset = db
        .select({ run: Run.runId })
        .from(Run)
        .innerJoin(Thread, eq(Thread.threadId, Run.threadId))
        .where(and(endedSince(since), setupPending()));
      return db
        .select({
          run: ranked.run,
          thread: ranked.thread,
          status: ranked.status,
          done: ranked.done,
          title: Thread.title,
          parent: parentOf(Thread.payload),
        })
        .from(ranked)
        .innerJoin(Thread, eq(Thread.threadId, ranked.thread))
        .where(
          and(
            eq(ranked.rn, 1),
            inArray(ranked.status, ['failed', 'completed']),
            gte(ranked.done, since),
            notInArray(ranked.thread, going),
            notInArray(ranked.run, unset),
            isNull(Thread.deletedAt),
            isNull(field(Thread.payload, 'archivedAt')),
          ),
        )
        .all();
    });
    const hits = yield* limitStops(db, rows);
    const failed = rows.filter((r) => r.status === 'failed' && !hits.get(r.run)?.[0]);
    const errors = new Map<string, string>();
    for (const item of yield* wordsOf(db, failed))
      if (item.type === 'error' && item.run !== null) errors.set(item.run, JSON.stringify(item.payload));
    const cut = failed.filter((r) => r.parent && whyOf(errors.get(r.run) ?? '') === 'offline');
    const out: Stop[] = [];
    for (const r of rows) {
      const [hit, resets] = hits.get(r.run) ?? [false, null];
      const why = hit ? 'limit' : r.parent ? null : whyOf(errors.get(r.run) ?? '');
      if (!why) continue;
      const stopped = epochMs(r.done);
      const helpers =
        why === 'offline'
          ? cut
              .filter((c) => c.parent === r.thread && epochMs(c.done) >= stopped - SAME_CUT_MS)
              .map((c) => `“${(c.title ?? '').slice(0, 80)}” (thread ${c.thread})`)
          : [];
      out.push({
        thread: r.thread,
        title: r.title ?? '',
        run: r.run,
        stopped,
        resets_at: resets,
        why,
        ...(helpers.length ? { helpers } : {}),
      });
    }
    return out;
  });
}

// Why a chat a limit stopped needs no "continue" any more. T3 settles a child chat (a subagent's, a delegated task's)
// itself when its run ends, limit or not, so only a top-level chat's settle counts: the owner's, or a companion's
// review that settled itself once done.
export const SETTLED_BY = {
  deleted: 'deleted',
  archived: 'archived',
  marked: 'marked settled in T3',
  wrote: 'you wrote in it since',
  finished: 'a later run finished',
  started: 'started again since',
} as const;

// Why a chat is closed in T3 ('' while it is open): gone, archived, or marked settled (a child chat's settle is T3's own).
// `thread` is null when T3 has no such chat.
export function closedBy(
  thread: { deleted: string | null; payload: Record<string, unknown> | null; parent: string | null } | null,
): string {
  const p = thread?.payload;
  if (!thread || !p || thread.deleted || p['deletedAt']) return SETTLED_BY.deleted;
  if (p['archivedAt']) return SETTLED_BY.archived;
  return p['settledOverride'] === 'settled' && !thread.parent ? SETTLED_BY.marked : '';
}

// {run: why its chat is settled} for those of these stopped runs whose chat is; a run T3 no longer has counts as
// deleted. Three queries: the runs and their chats, the later runs, the owner's messages.
export function settled(db: T3, runs: readonly string[]): Effect.Effect<Record<string, string>, T3DbError> {
  return Effect.gen(function* settled() {
    const out: Record<string, string> = {};
    if (!runs.length) return out;
    const rows = yield* query(() =>
      db
        .select({
          run: Run.runId,
          thread: Run.threadId,
          done: Run.completedAt,
          deleted: Thread.deletedAt,
          payload: Thread.payload,
          parent: parentOf(Thread.payload),
        })
        .from(Run)
        .leftJoin(Thread, eq(Thread.threadId, Run.threadId))
        .where(inArray(Run.runId, [...runs]))
        .all(),
    );
    const found = new Map(rows.map((r) => [r.run, r]));
    const open: { run: string; thread: string; stopped: number }[] = [];
    for (const run of runs) {
      const r = found.get(run);
      const closed = closedBy(r ?? null);
      if (closed) out[run] = closed;
      else if (r) open.push({ run, thread: r.thread, stopped: epochMs(r.done) });
    }
    if (!open.length) return out;
    const threads = [...new Set(open.map((o) => o.thread))];
    const later = yield* query(() =>
      db
        .select({
          run: Run.runId,
          thread: Run.threadId,
          status: Run.status,
          asked: Run.requestedAt,
          done: Run.completedAt,
        })
        .from(Run)
        .where(and(inArray(Run.threadId, threads), ne(Run.status, 'queued'))) // a queued run waits behind the paused turn
        .all(),
    );
    const wrote = yield* query(() =>
      db
        .select({ thread: Message.threadId, at: Message.createdAt })
        .from(Message)
        .where(and(inArray(Message.threadId, threads), typedInT3()))
        .all(),
    );
    for (const o of open) {
      const since = (at: string | null) => epochMs(at) > o.stopped;
      const next = later.filter((l) => l.thread === o.thread && l.run !== o.run && (since(l.asked) || since(l.done)));
      if (wrote.some((m) => m.thread === o.thread && since(m.at))) out[o.run] = SETTLED_BY.wrote;
      else if (next.some((l) => l.status === 'completed')) out[o.run] = SETTLED_BY.finished;
      else if (next.length) out[o.run] = SETTLED_BY.started;
    }
    return out;
  });
}
