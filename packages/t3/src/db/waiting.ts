// Whether a chat that shows nothing running still waits for something, and on what. Every feature that would remind,
// fail, time out, settle or clean up a quiet chat asks this one reading first.
import { and, eq, inArray, isNotNull, not, notInArray, desc, sql } from 'drizzle-orm';
import { Effect } from 'effect';
import type { Waiting } from '@agentlab/core/bridge';
import { DAY_MS, HOUR_MS, MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { stopCause } from '../ended.ts';
import {
  epochMs,
  field,
  isHeld,
  query,
  remoteHelpers,
  SETTLED,
  startedBy,
  textOf,
  type T3,
  type T3DbError,
} from './index.ts';
import { limitStops } from './stopped.ts';
import { Message, PeerLink, ProviderThread, Request, Run, ScheduledTask, Subagent, Thread } from './schema.ts';
import { NATIVE_AGENT, subagentBusy } from './subagents.ts';

export type { Waiting };

export const WAKE_MS = 60_000; // a finished helper's lead, and a finished command's chat, is woken within this
export const RESUME_MS = 15 * MINUTE_MS; // how long T3 gets to carry on a run its restart cut
// past these a wait can no longer come back, and stops counting
export const HELPER_MS = 6 * HOUR_MS; // a helper's chat that changed nothing for this long
export const BACKGROUND_MS = 6 * HOUR_MS;
export const QUEUED_MS = 6 * HOUR_MS;
export const PULL_MS = 3 * DAY_MS;
export const LIMIT_MS = 5 * HOUR_MS; // a limit that names no reset
const UNREACHED_MS = HOUR_MS; // a linked machine that has not answered for this long
const MAX_DEPTH = 4; // a helper's helpers, and theirs

export interface Helper {
  thread: string;
  title: string;
  since: number;
  linked?: boolean; // it works on a linked machine only
}

export interface Waits {
  waiting: Waiting | null;
  helpers: Helper[]; // the ones still working or between their turns
  linked?: boolean; // only helpers on linked machines still go: nothing of the chat works here
}

export interface Clock {
  now?: number;
  restart?: number; // when the running T3 server started (0: unknown)
}

const short = (text: string): string => {
  const line = text.split(/\s+/).filter(Boolean).join(' ');
  return line.length > 48 ? `${line.slice(0, 47)}…` : line;
};

const none: Waits = { waiting: null, helpers: [] };

export function waitsOf(db: T3, thread: string, clock: Clock = {}, depth = 0): Effect.Effect<Waits, T3DbError> {
  return Effect.gen(function* waitsOf() {
    const now = clock.now ?? Date.now();
    const asked = yield* query(() =>
      db
        .select({ at: Request.createdAt })
        .from(Request)
        .where(and(eq(Request.threadId, thread), eq(Request.status, 'pending')))
        .limit(1)
        .get(),
    );
    if (asked) {
      return { waiting: { kind: 'question', label: 'an answer', since: epochMs(asked.at) }, helpers: [] };
    }
    const held = yield* query(() =>
      db
        .select({ at: Run.requestedAt })
        .from(Run)
        .where(and(eq(Run.threadId, thread), isHeld()))
        .orderBy(desc(Run.requestedAt))
        .limit(1)
        .get(),
    );
    const queued: Waiting | null =
      held && now - epochMs(held.at) < QUEUED_MS
        ? { kind: 'queued', label: 'a queued message', since: epochMs(held.at) }
        : null;
    const going = yield* query(() =>
      db
        .select({ id: Run.runId })
        .from(Run)
        .where(and(eq(Run.threadId, thread), notInArray(Run.status, SETTLED), not(isHeld())))
        .limit(1)
        .get(),
    );
    if (going) return none; // it runs: nothing to wait out
    const last = yield* query(() =>
      db
        .select({
          run: Run.runId,
          status: Run.status,
          requested: Run.requestedAt,
          done: Run.completedAt,
        })
        .from(Run)
        .where(and(eq(Run.threadId, thread), not(isHeld())))
        .orderBy(desc(sql`coalesce(${Run.completedAt}, ${Run.requestedAt})`), desc(Run.requestedAt))
        .limit(1)
        .get(),
    );
    if (!last) return { waiting: queued, helpers: [] };
    const ended = epochMs(last.done);
    if (last.status === 'completed' || last.status === 'failed') {
      const [hit, resets] = (yield* limitStops(db, [
        { run: last.run, thread, status: last.status, done: last.done },
      ])).get(last.run) ?? [false, null];
      const until = resets ?? ended + LIMIT_MS;
      if (hit && now < until + RESUME_MS) {
        return { waiting: { kind: 'limit', label: 'the usage limit to reset', since: ended, until }, helpers: [] };
      }
    }
    if (last.status === 'cancelled' || last.status === 'interrupted') {
      const cut = stopCause({ ended, requested: epochMs(last.requested) }, clock.restart ?? 0, now);
      const resumes = cut !== 'owner' && now - ended < RESUME_MS;
      return {
        waiting: resumes ? { kind: 'restart', label: 'T3 to carry on after a restart', since: ended } : queued,
        helpers: [],
      };
    }
    if (last.status !== 'completed') return { waiting: queued, helpers: [] };
    const helpers = yield* helpersOf(db, thread, ended, clock, depth);
    if (helpers.length) {
      const linked = helpers.every((h) => h.linked) && !(yield* background(db, thread, ended, now, clock.restart ?? 0));
      return { waiting: helperWait(helpers), helpers, linked };
    }
    const other =
      (yield* background(db, thread, ended, now, clock.restart ?? 0)) ??
      (yield* pullWatch(db, thread, now)) ??
      (yield* scheduled(db, thread, ended)) ??
      queued;
    return { waiting: other, helpers };
  });
}

// What the chat waits on, or null when it waits on nothing: a turn that ended with nothing pending.
export const waitingOn = (db: T3, thread: string, clock: Clock = {}): Effect.Effect<Waiting | null, T3DbError> =>
  Effect.map(waitsOf(db, thread, clock), (w) => w.waiting);

function helperWait(helpers: Helper[]): Waiting {
  const [first] = helpers;
  const label = helpers.length === 1 ? short(first?.title ?? '') || 'a helper' : `${helpers.length} helpers`;
  return { kind: 'helper', label, since: Math.min(...helpers.map((h) => h.since)) };
}

// Whether the linked machine a helper runs on can still answer; T3's task names it ('' on an older one).
function reachable(db: T3, environment: string, now: number) {
  if (!environment) return Effect.succeed(true);
  return Effect.map(
    query(() => db.select().from(PeerLink).where(eq(PeerLink.environmentId, environment)).get()),
    (link) => Boolean(link) && !(link?.lastError && now - epochMs(link.lastReachedAt) > UNREACHED_MS),
  );
}

// The helpers a finished lead still waits on: one T3 has no result of yet (it ended its turn to wait on work of its
// own), a Claude subagent not heard from, one whose run ended after the lead's own and has not woken it yet, one that
// waits itself, and those on linked machines.
function helpersOf(db: T3, thread: string, ended: number, clock: Clock, depth: number) {
  return Effect.gen(function* helpersOf() {
    const now = clock.now ?? Date.now();
    const out: Helper[] = [];
    const environments = new Map(
      (yield* query(() =>
        db
          .select({
            child: field(Subagent.payload, 'remoteChild.threadId'),
            environment: field(Subagent.payload, 'remoteChild.environmentId'),
          })
          .from(Subagent)
          .where(and(eq(Subagent.threadId, thread), isNotNull(field(Subagent.payload, 'remoteChild.threadId'))))
          .all(),
      )).map((r) => [r.child ?? '', r.environment ?? '']),
    );
    for (const r of yield* remoteHelpers(db, [thread], now)) {
      const waking = epochMs(r.completedAt) > ended && now - epochMs(r.completedAt) < WAKE_MS;
      if (!waking && !(r.running && (yield* reachable(db, environments.get(r.thread) ?? '', now)))) continue;
      // one that just finished wakes the lead here
      out.push({ thread: r.thread, title: r.title ?? '', since: ended, linked: !waking });
    }
    const kids = yield* query(() =>
      db
        .select({
          id: Thread.threadId,
          title: Thread.title,
          created: Thread.createdAt,
          updated: Thread.updatedAt,
          deleted: Thread.deletedAt,
          archived: field(Thread.payload, 'archivedAt'),
        })
        .from(Thread)
        .where(startedBy(Thread.payload, [thread]))
        .all(),
    );
    if (!kids.length) return out;
    const ids = kids.map((k) => k.id);
    const reported = ids.some((id) => NATIVE_AGENT.test(id))
      ? (yield* query(() =>
          db
            .select({ text: textOf(Message.payload) })
            .from(Message)
            .where(and(eq(Message.threadId, thread), eq(Message.role, 'user')))
            .all(),
        )).map((r) => r.text ?? '')
      : [];
    const done = yield* query(() =>
      db.select({ thread: Run.threadId, done: Run.completedAt }).from(Run).where(inArray(Run.threadId, ids)).all(),
    );
    const open = new Set(
      (yield* query(() =>
        db
          .select({ thread: Run.threadId })
          .from(Run)
          .where(and(inArray(Run.threadId, ids), notInArray(Run.status, SETTLED), not(isHeld())))
          .all(),
      )).map((r) => r.thread),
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
    for (const k of kids) {
      const waking = done.some((r) => r.thread === k.id && epochMs(r.done) > ended && now - epochMs(r.done) < WAKE_MS);
      const gone = Boolean(k.deleted || k.archived);
      const going = open.has(k.id) || waking;
      const own = !going && !gone && depth < MAX_DEPTH ? yield* waitsOf(db, k.id, clock, depth + 1) : none;
      const busy =
        going ||
        (!gone && working.has(k.id) && now - epochMs(k.updated) < HELPER_MS) ||
        subagentBusy(k.id, k.updated, reported, now) ||
        own.waiting !== null;
      // one here that only waits on a linked machine itself (its own phone test) works nothing here either
      const linked = Boolean(own.linked);
      if (busy) out.push({ thread: k.id, title: k.title ?? '', since: epochMs(k.created) || ended, linked });
    }
    return out;
  });
}

// Background work T3 lists that the chat waits on, or the last of it just taken off (T3 wakes the chat next). A
// command the chat doesn't wait on (a server it left running) is marked so; one older than the server died with it.
function background(db: T3, thread: string, ended: number, now: number, restart: number) {
  return Effect.gen(function* background() {
    const rows = yield* query(() =>
      db
        .select({ payload: ProviderThread.payload })
        .from(ProviderThread)
        .where(eq(ProviderThread.threadId, thread))
        .all(),
    );
    for (const { payload } of rows) {
      const left = Array.isArray(payload['pendingBackgroundTasks']) ? payload['pendingBackgroundTasks'] : [];
      const changed = epochMs(payload['updatedAt']);
      const awaited = left.find((task: { awaited?: unknown }) => task.awaited !== false) as
        { description?: unknown } | undefined;
      const alive = now - ended < BACKGROUND_MS && !(restart > 0 && changed > 0 && changed < restart);
      const woken = !left.length && changed > ended + SECOND_MS && now - changed < WAKE_MS;
      if ((awaited && alive) || woken) {
        const words = typeof awaited?.description === 'string' ? short(awaited.description) : '';
        const wait: Waiting = { kind: 'background', label: words || 'a background command', since: ended };
        return wait;
      }
    }
    return null;
  });
}

// A pull request T3 watches for the chat: it wakes the chat when its checks or reviews move.
function pullWatch(db: T3, thread: string, now: number) {
  return Effect.gen(function* pullWatch() {
    const row = yield* query(() =>
      db.select({ payload: Thread.payload }).from(Thread).where(eq(Thread.threadId, thread)).get(),
    );
    const links: unknown = row?.payload['pullRequests'];
    for (const link of Array.isArray(links) ? links : []) {
      const { watch, number } = link as { watch?: { startedAt?: unknown } | null; number?: unknown };
      const since = epochMs(typeof watch?.startedAt === 'string' ? watch.startedAt : null);
      if (watch && now - since < PULL_MS) {
        const wait: Waiting = { kind: 'pr', label: `pull request #${Number(number)}`, since };
        return wait;
      }
    }
    return null;
  });
}

// A scheduled task that comes back to this chat.
function scheduled(db: T3, thread: string, ended: number) {
  return Effect.map(
    query(() =>
      db
        .select({ title: ScheduledTask.title, next: ScheduledTask.nextRunAt })
        .from(ScheduledTask)
        .where(
          and(eq(ScheduledTask.threadId, thread), eq(ScheduledTask.enabled, 1), isNotNull(ScheduledTask.nextRunAt)),
        )
        .limit(1)
        .get(),
    ),
    (task): Waiting | null =>
      task
        ? {
            kind: 'schedule',
            label: short(task.title ?? '') || 'a scheduled run',
            since: ended,
            until: epochMs(task.next),
          }
        : null,
  );
}
