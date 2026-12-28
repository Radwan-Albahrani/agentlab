// A chat's turn as T3's database shows it: its runs going, its newest run and what it said, the chats it started.
// How the newest run ended (finished, a restart's cut, its owner's stop) is @agentlab/t3's reading of these facts.
import { and, desc, eq, gte, inArray, isNull, not, notInArray, sql } from 'drizzle-orm';
import { Effect } from 'effect';
import { HOUR_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import {
  dbError,
  epochMs,
  field,
  isHeld,
  query,
  SETTLED,
  stamp,
  startedBy,
  textOf,
  typedInT3,
  type T3,
  type T3DbError,
} from './index.ts';
import { limitStops } from './stopped.ts';
import { Message, ProviderThread, Run, Subagent, Thread } from './schema.ts';
import { NATIVE_AGENT, subagentBusy } from './subagents.ts';

export interface TurnRead {
  ran: boolean; // the chat has a run at all
  run: string; // the newest run ('' : none)
  status: string; // its T3 status
  requested: number; // when it was asked for (epoch ms, 0: none)
  ended: number; // when it ended (epoch ms, 0: not yet)
  limit: boolean; // a usage limit stopped it (read from its words or error)
  continuation: boolean; // it is T3's own continuation of a run its restart cut
  byOwner: boolean; // it was asked by a message the owner typed in T3
  going: { thread: string; status: string }[]; // runs going in the chat and the chats it started
  awaiting: boolean; // its turn finished, but a command it left in the background wakes it when done
  activity: number; // the newest change, run or message in the chat or its children (epoch ms, 0: none)
  gone: '' | 'archived' | 'deleted'; // the chat is out of the owner's T3
}

const WAKE_MS = 60_000; // a finished helper's lead is woken within this
const REMOTE_MS = 3 * HOUR_MS; // a helper on a linked machine silent for longer went away with it

// Whether T3 lists background work the chat waits on, or just took the last of it off (it wakes the chat next).
// A command the chat doesn't wait on (a server it left running) is marked so.
function awaits(db: T3, thread: string, ended: number, now: number) {
  return Effect.gen(function* awaits() {
    const rows = yield* query(() =>
      db
        .select({ payload: ProviderThread.payload })
        .from(ProviderThread)
        .where(eq(ProviderThread.threadId, thread))
        .all(),
    );
    return rows.some(({ payload }) => {
      const left = Array.isArray(payload['pendingBackgroundTasks']) ? payload['pendingBackgroundTasks'] : [];
      if (left.length) return left.some((task: { awaited?: unknown }) => task.awaited !== false);
      const changed = epochMs(payload['updatedAt']);
      return changed > ended + SECOND_MS && now - changed < WAKE_MS;
    });
  });
}

// The chat's turn now.
export function readTurn(db: T3, thread: string, now = Date.now()): Effect.Effect<TurnRead, T3DbError> {
  return Effect.gen(function* readTurn() {
    const chat = yield* query(() =>
      db
        .select({
          deleted: Thread.deletedAt,
          archived: field(Thread.payload, 'archivedAt'),
          gone: field(Thread.payload, 'deletedAt'),
        })
        .from(Thread)
        .where(eq(Thread.threadId, thread))
        .get(),
    );
    const kids = (yield* query(() =>
      db
        .select({ id: Thread.threadId })
        .from(Thread)
        .where(startedBy(Thread.payload, [thread]))
        .all(),
    )).map((t) => t.id);
    const threads = [thread, ...kids];
    const going = (yield* query(() =>
      db
        .select({ thread: Run.threadId, status: Run.status })
        .from(Run)
        .where(and(inArray(Run.threadId, threads), notInArray(Run.status, SETTLED), not(isHeld())))
        .all(),
    )).map((r) => ({ thread: r.thread, status: r.status ?? '' }));
    const newest = yield* query(() =>
      db
        .select({
          run: Run.runId,
          status: Run.status,
          requested: Run.requestedAt,
          ended: Run.completedAt,
          continuation: field(Run.payload, 'restartContinuationOfRunId'),
          message: field(Run.payload, 'userMessageId'),
        })
        .from(Run)
        .where(and(eq(Run.threadId, thread), not(isHeld())))
        // the run that ended last (or started last while it goes): a queued message cancelled early never hides a cut
        .orderBy(desc(sql`coalesce(${Run.completedAt}, ${Run.requestedAt})`), desc(Run.requestedAt))
        .limit(1)
        .get(),
    );
    // A lead that finished its turn while a helper it handed work to still works is woken by it: its turn goes on
    if (!going.length && newest?.status === 'completed') {
      going.push(...(yield* helping(db, thread, kids, epochMs(newest.ended), now)));
      going.push(...(yield* helpingAfar(db, thread, epochMs(newest.ended), now)));
    }
    const awaiting =
      !going.length && newest?.status === 'completed' && (yield* awaits(db, thread, epochMs(newest.ended), now));
    const message = newest?.message;
    const byOwner = message
      ? (yield* query(() =>
          db
            .select({ id: Message.messageId })
            .from(Message)
            .where(and(eq(Message.messageId, message), typedInT3()))
            .get(),
        )) !== undefined
      : false;
    const gone: TurnRead['gone'] = chat?.deleted || chat?.gone ? 'deleted' : chat?.archived ? 'archived' : '';
    const status = newest?.status ?? '';
    // a usage limit is read only off a settled newest run that finished or failed
    const settled = newest && !going.length && (status === 'completed' || status === 'failed');
    const ended = newest && { run: newest.run, thread, status: newest.status, done: newest.ended };
    const limit = settled && ended ? ((yield* limitStops(db, [ended])).get(newest.run)?.[0] ?? false) : false;
    return {
      ran: newest !== undefined,
      run: newest?.run ?? '',
      status,
      requested: epochMs(newest?.requested),
      ended: epochMs(newest?.ended),
      limit,
      continuation: Boolean(newest?.continuation),
      byOwner,
      going,
      awaiting,
      activity: yield* activityOf(db, threads),
      gone,
    };
  });
}

// The helpers the lead still waits on with no run of theirs going: one T3 has no result of yet (it ended its turn to wait
// on work of its own), a Claude subagent not heard from, and one whose run ended after the lead's own and has not woken
// it yet.
function helping(db: T3, thread: string, kids: string[], ended: number, now: number) {
  return Effect.gen(function* helping() {
    if (!kids.length) return [];
    const rows = yield* query(() =>
      db
        .select({ id: Thread.threadId, updated: Thread.updatedAt })
        .from(Thread)
        .where(inArray(Thread.threadId, kids))
        .all(),
    );
    const reported = rows.some((r) => NATIVE_AGENT.test(r.id))
      ? (yield* query(() =>
          db
            .select({ text: textOf(Message.payload) })
            .from(Message)
            .where(and(eq(Message.threadId, thread), eq(Message.role, 'user')))
            .all(),
        )).map((r) => r.text ?? '')
      : [];
    const done = yield* query(() =>
      db.select({ thread: Run.threadId, done: Run.completedAt }).from(Run).where(inArray(Run.threadId, kids)).all(),
    );
    const working = new Set(
      (yield* query(() =>
        db
          .select({ id: Subagent.childThreadId })
          .from(Subagent)
          .where(and(eq(Subagent.threadId, thread), eq(Subagent.origin, 'app_owned'), eq(Subagent.status, 'running')))
          .all(),
      )).map((s) => s.id),
    );
    const waking = (id: string) =>
      done.some((r) => r.thread === id && epochMs(r.done) > ended && now - epochMs(r.done) < WAKE_MS);
    return rows
      .filter((r) => working.has(r.id) || subagentBusy(r.id, r.updated, reported, now) || waking(r.id))
      .map((r) => ({ thread: r.id, status: 'running' }));
  });
}

// Its helpers on a linked machine, whose chats are not in this T3: one with no result yet, or whose result came after the
// lead's turn and has not woken it yet.
const helpingAfar = (db: T3, thread: string, ended: number, now: number) =>
  Effect.map(
    query(() =>
      db
        .select({
          id: Subagent.subagentId,
          status: Subagent.status,
          started: Subagent.startedAt,
          done: Subagent.completedAt,
        })
        .from(Subagent)
        .where(and(eq(Subagent.threadId, thread), eq(Subagent.origin, 'app_owned'), isNull(Subagent.childThreadId)))
        .all(),
    ),
    (rows) =>
      rows
        .filter((r) =>
          r.status === 'running'
            ? now - epochMs(r.started) < REMOTE_MS
            : epochMs(r.done) > ended && now - epochMs(r.done) < WAKE_MS,
        )
        .map((r) => ({ thread: r.id, status: 'running' })),
  );

const activityOf = (db: T3, threads: string[]): Effect.Effect<number, T3DbError> =>
  Effect.try({
    try: () => {
      const changed = db
        .select({ at: Thread.updatedAt })
        .from(Thread)
        .where(inArray(Thread.threadId, threads))
        .orderBy(desc(Thread.updatedAt))
        .limit(1)
        .get();
      const asked = db
        .select({ at: Run.requestedAt, ended: Run.completedAt })
        .from(Run)
        .where(inArray(Run.threadId, threads))
        .orderBy(desc(Run.requestedAt))
        .limit(1)
        .get();
      const said = db
        .select({ at: Message.createdAt })
        .from(Message)
        .where(inArray(Message.threadId, threads))
        .orderBy(desc(Message.createdAt))
        .limit(1)
        .get();
      return Math.max(epochMs(changed?.at), epochMs(asked?.at), epochMs(asked?.ended), epochMs(said?.at));
    },
    catch: dbError,
  });

// Which of these message ids T3 has: a message sent with an id of ours shows here once it landed.
export const landed = (db: T3, ids: readonly string[]): Effect.Effect<Set<string>, T3DbError> =>
  Effect.try({
    try: () => {
      if (!ids.length) return new Set<string>();
      const rows = db
        .select({ id: Message.messageId })
        .from(Message)
        .where(inArray(Message.messageId, [...ids]))
        .all();
      return new Set(rows.map((r) => r.id));
    },
    catch: dbError,
  });

// The chat a start carrying `key` in its first message made, if T3 has one: titled `title`, made since `since` (epoch
// ms). How a start that was cut off (a timeout, a restart) is found instead of started again.
export const startedWith = (db: T3, title: string, since: number, key: string): Effect.Effect<string, T3DbError> =>
  Effect.try({
    try: () => {
      const chats = db
        .select({ id: Thread.threadId })
        .from(Thread)
        .where(and(eq(Thread.title, title), gte(Thread.createdAt, stamp(since))))
        .all()
        .map((t) => t.id);
      if (!chats.length) return '';
      const first = db
        .select({ thread: Message.threadId, text: field(Message.payload, 'text') })
        .from(Message)
        .where(inArray(Message.threadId, chats))
        .orderBy(Message.createdAt)
        .all();
      return first.find((m) => (m.text ?? '').includes(key))?.thread ?? '';
    },
    catch: dbError,
  });
