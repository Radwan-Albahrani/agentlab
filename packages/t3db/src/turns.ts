// A chat's turn as T3's database shows it, and how its newest run ended: the one reading of "is it running, did it
// finish, did a T3 restart cut it, or did its owner stop it" that Docket's runs and the companion's tasks both follow.
// An owner's stop is final: nothing that reads `owner_stopped` may continue the chat by itself.
import { and, desc, eq, gte, inArray, notInArray, sql } from 'drizzle-orm';
import { epoch, field, parentOf, SETTLED, stamp, typedInT3, type T3 } from './index.ts';
import { limitStops } from './stopped.ts';
import { Message, Run, Thread } from './schema.ts';

// A run cut by a T3 restart ends this close to the server's start (T3 marks the runs it lost at shutdown or start).
export const RESTART_CUT_S = 120;

// running: the chat or a chat it started has a run going; none: it never ran. The rest say how its newest run ended.
// owner_stopped: cancelled or interrupted by someone (the owner in T3, or agentlab's own stop) outside a restart.
export const TURN_ENDS = ['finished', 'failed', 'limit', 'restart_cut', 'owner_stopped'] as const;
export type TurnEnd = (typeof TURN_ENDS)[number];
export type TurnState = 'running' | 'none' | TurnEnd;

export interface Turn {
  state: TurnState;
  run: string; // the newest run ('' : none)
  status: string; // its T3 status
  ended: number; // when it ended (epoch s, 0: not yet)
  continuation: boolean; // it is T3's own continuation of a run its restart cut
  byOwner: boolean; // it was asked by a message the owner typed in T3
  going: { thread: string; status: string }[]; // runs going in the chat and the chats it started
  activity: number; // the newest change, run or message in the chat or its children (epoch s, 0: none)
  gone: '' | 'archived' | 'deleted'; // the chat is out of the owner's T3
}

export interface NewestRun {
  status: string;
  requested: number;
  ended: number;
}

// How a settled newest run ended. restart: when the running T3 server started (epoch s, 0: unknown); limit: a usage
// limit stopped it (read from its words or error). A cut needs the run to have been live when T3 went down: asked
// before the start and ended within RESTART_CUT_S of it. Anything else cancelled or interrupted is someone's stop.
export function endedHow(run: NewestRun, restart: number, limit = false): TurnEnd {
  if (run.status === 'completed') return limit ? 'limit' : 'finished';
  if (run.status === 'failed') return limit ? 'limit' : 'failed';
  const cut = restart > 0 && run.requested < restart && Math.abs(run.ended - restart) <= RESTART_CUT_S && run.ended > 0;
  if (run.status === 'cancelled' || run.status === 'interrupted') return cut ? 'restart_cut' : 'owner_stopped';
  return 'failed'; // rolled_back and any settled status T3 adds later
}

// Who ended a settled turn, judged at `now` (epoch s): a stop that ended after T3's start and under RESTART_CUT_S ago is
// unsure, since a restart T3 has not written its new start for yet looks the same, and waits for T3 to come back.
export function endedBy(
  turn: Pick<Turn, 'state' | 'ended'>,
  restart: number,
  now: number,
): 'finished' | 'restart' | 'owner' | 'unsure' {
  if (turn.state === 'restart_cut') return 'restart';
  if (turn.state !== 'owner_stopped') return 'finished';
  return restart > 0 && turn.ended > restart && now - turn.ended < RESTART_CUT_S ? 'unsure' : 'owner';
}

// The chat's turn now. restart: when the running T3 server started (epoch s, 0: unknown).
export function readTurn(db: T3, thread: string, restart: number): Turn {
  const chat = db
    .select({
      deleted: Thread.deletedAt,
      archived: field(Thread.payload, 'archivedAt'),
      gone: field(Thread.payload, 'deletedAt'),
    })
    .from(Thread)
    .where(eq(Thread.threadId, thread))
    .get();
  const kids = db
    .select({ id: Thread.threadId })
    .from(Thread)
    .where(eq(parentOf(Thread.payload), thread))
    .all()
    .map((t) => t.id);
  const threads = [thread, ...kids];
  const going = db
    .select({ thread: Run.threadId, status: Run.status })
    .from(Run)
    .where(and(inArray(Run.threadId, threads), notInArray(Run.status, SETTLED)))
    .all()
    .map((r) => ({ thread: r.thread, status: r.status ?? '' }));
  const newest = db
    .select({
      run: Run.runId,
      status: Run.status,
      requested: Run.requestedAt,
      ended: Run.completedAt,
      continuation: field(Run.payload, 'restartContinuationOfRunId'),
      message: field(Run.payload, 'userMessageId'),
    })
    .from(Run)
    .where(eq(Run.threadId, thread))
    // the run that ended last (or started last while it goes): a queued message cancelled early never hides a cut
    .orderBy(desc(sql`coalesce(${Run.completedAt}, ${Run.requestedAt})`), desc(Run.requestedAt))
    .limit(1)
    .get();
  const byOwner = newest?.message
    ? db
        .select({ id: Message.messageId })
        .from(Message)
        .where(and(eq(Message.messageId, newest.message), typedInT3()))
        .get() !== undefined
    : false;
  const gone: Turn['gone'] = chat?.deleted || chat?.gone ? 'deleted' : chat?.archived ? 'archived' : '';
  const base = {
    run: newest?.run ?? '',
    status: newest?.status ?? '',
    ended: epoch(newest?.ended),
    continuation: Boolean(newest?.continuation),
    byOwner,
    going,
    activity: activityOf(db, threads),
    gone,
  };
  if (going.length) return { state: 'running', ...base };
  if (!newest) return { state: 'none', ...base };
  const run = { status: newest.status ?? '', requested: epoch(newest.requested), ended: epoch(newest.ended) };
  const ended = { run: newest.run, thread, status: newest.status, done: newest.ended };
  const limit =
    run.status === 'completed' || run.status === 'failed' ? limitStops(db, [ended]).get(newest.run)?.[0] : false;
  return { state: endedHow(run, restart, limit ?? false), ...base };
}

function activityOf(db: T3, threads: string[]): number {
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
  return Math.max(epoch(changed?.at), epoch(asked?.at), epoch(asked?.ended), epoch(said?.at));
}

// Which of these message ids T3 has: a message sent with an id of ours shows here once it landed.
export function landed(db: T3, ids: readonly string[]): Set<string> {
  if (!ids.length) return new Set();
  const rows = db
    .select({ id: Message.messageId })
    .from(Message)
    .where(inArray(Message.messageId, [...ids]))
    .all();
  return new Set(rows.map((r) => r.id));
}

// The chat a start carrying `key` in its first message made, if T3 has one: titled `title`, made since `since` (epoch
// s). How a start that was cut off (a timeout, a restart) is found instead of started again.
export function startedWith(db: T3, title: string, since: number, key: string): string {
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
}

// `message.dispatch` for T3's orchestration socket: a message into a chat under ids derived from `key`, so T3's
// command receipts take it once however often it is sent, and `landed` sees it by its message id.
export function dispatchOf(thread: string, key: string, text: string): Record<string, unknown> {
  return {
    type: 'message.dispatch',
    commandId: `agentlab:${key}`,
    messageId: messageIdOf(key),
    threadId: thread,
    text,
    attachments: [],
    createdBy: 'agent',
    creationSource: 'mcp',
    dispatchMode: { type: 'queue_after_active' },
  };
}

export function messageIdOf(key: string): string {
  return `message:agentlab:${key}`;
}
