// The ping loop: reads each agent's T3 database (the host agent's through its Accounts app) and pings its owner once per
// finished top-level chat or pending request. It senses; each ping it decides on is a `bark` job for their iPhone and a
// `web-push` job per browser in the hub's queue, which delivers them.
import type { Note, Outcome } from '@agentlab/core/notify';
import { wide } from '@agentlab/platform/log/wide';
import { HOUR_MS, epochMs } from '@agentlab/platform/utils/time';
import { Context, Effect, Layer, Semaphore } from 'effect';
import type { T3ActivityApi } from '@/features/chats/index.ts';
import { whyOf } from '@/core/errors.ts';
import { WatchFailed } from './errors.ts';
import { PushService } from './service.ts';
import { PushSentService } from './sent.service.ts';
import type { BarkSettings } from './utils/settings.ts';
import type { Ping } from './utils/types.ts';
import type { WebPushData } from './jobs.ts';
import { LATE_MS } from './utils/bark.ts';
import { iso } from './utils/marks.ts';
import { noteMessage, notePing, phoneFor } from './utils/note.ts';
import {
  HOURLY_CAP,
  PER_THREAD_GAP_MS,
  URGENT,
  browserFor,
  finishedRuns,
  newRequests,
  pingFor,
  type Found,
  type Job,
} from './utils/watch.ts';

export interface WatcherOptions {
  t3: T3ActivityApi;
  owner: (agent: string) => string; // their devices alone hear about the agent
  deliver?: (p: Ping) => Promise<unknown>; // to their iPhone; none when no Bark server is set up
  webPush: (data: WebPushData) => Promise<unknown>; // to each of their browsers
  // the notes the agent sent its owner (`notify`), and saying what came of one
  notes?: {
    pending: (agent: string) => Promise<Note[]>;
    taken: (agent: string, id: string, outcome: Outcome) => Promise<unknown>;
  };
  page?: (agent: string) => string; // the agent's page on the hub: a note with no chat to open links there
  // held until the agent wrote something since `seen`: the state it is at now
  changed?: (agent: string, seen: string) => Promise<string>;
}

export interface WatcherApi {
  readonly status: ReadonlyMap<string, string>; // agent -> 'watching' or what went wrong
  readonly jobs: ReadonlyMap<string, ReadonlyMap<string, Job>>; // agent -> {thread: job running or settling}
  // one look at each agent; one agent's failure never stops the others'
  round(profiles: string[]): Effect.Effect<void>;
  check(p: string, at?: number): Effect.Effect<void, WatchFailed>;
  // waits for the agent to write something, then looks: false when it has no changes feed to wait on
  follow(p: string): Effect.Effect<boolean>;
}

export class PushWatcherService extends Context.Service<PushWatcherService, WatcherApi>()(
  'agentlab/push/PushWatcherService',
) {
  static make(options: WatcherOptions): Effect.Effect<WatcherApi, never, PushService | PushSentService> {
    return Effect.gen(function* watcher() {
      const { t3, owner, deliver, webPush, notes, page, changed } = options;
      const settings = yield* PushService;
      const sent = yield* PushSentService; // each agent's watermarks and each chat's last ping, kept across restarts
      const status = new Map<string, string>();
      const jobs = new Map<string, Map<string, Job>>(); // agent -> {thread: job running or settling}
      const hour = new Map<string, number[]>(); // person -> their pings in the last hour
      const read = new Set<string>(); // the agents read since the hub started
      const seen = new Map<string, string>(); // agent -> where its changes feed stood
      const locks = new Map<string, Semaphore.Semaphore>(); // one look at an agent at a time

      // `again`: a run read a second time after a restart, told only if it never was
      const emit = (
        p: string,
        f: Found,
        s: BarkSettings,
        at: number,
        again: boolean,
      ): Effect.Effect<void, WatchFailed> =>
        Effect.gen(function* emitting() {
          const person = owner(p);
          if (!person) return;
          if (again && ((yield* sent.pingedAt(f.tid)) ?? 0) >= f.at) return;
          if (f.kind === 'done' || f.kind === 'stopped') {
            // told this late, the owner may have read it already
            if (at - f.at > LATE_MS && epochMs(f.visitedAt ?? null) >= f.at) return;
            if (s.finished === 'agent') return; // the agent says when
            const noted = yield* sent.notedAt(f.tid);
            if (noted !== undefined && f.since && noted >= epochMs(f.since)) return; // it already did: never twice
          }
          // no phone linked, muted, or one Bark has no push token for, and no browser: nothing to send, nothing logged
          const phone = !s.muted && s.device_key && !s.reregister ? deliver : undefined;
          const browsers = yield* settings.subscriptions(person);
          if (!phone && !browsers.length) return;
          if (
            (f.kind === 'done' || f.kind === 'stopped') &&
            at - ((yield* sent.pingedAt(f.tid)) ?? 0) < PER_THREAD_GAP_MS
          )
            return;
          if (!URGENT.has(f.kind)) {
            const recent = (hour.get(person) ?? []).filter((t) => at - t < HOUR_MS);
            hour.set(person, recent);
            if (recent.length >= HOURLY_CAP) return;
            recent.push(at);
          }
          yield* sent.setPingedAt(f.tid, at);
          const ping = pingFor(t3, p, person, f);
          const message = browserFor(ping, f.tid);
          yield* Effect.tryPromise({
            try: async () => {
              for (const sub of browsers) {
                await webPush({ person, endpoint: sub.endpoint, case: message.tag, message });
              }
              await phone?.(ping);
            },
            catch: (error) => new WatchFailed({ message: whyOf(error) }),
          }).pipe(wide('hub.push.ping', { agent: p, kind: f.kind }));
        });

      // one note to each of the owner's devices; it is marked before the agent is told, so it goes once
      const carry = (p: string, note: Note): Effect.Effect<void, WatchFailed> =>
        Effect.gen(function* carrying() {
          const person = owner(p);
          const s = person ? yield* settings.settings(person) : undefined;
          const browsers = person ? yield* settings.subscriptions(person) : [];
          const phone = s ? phoneFor(s, Boolean(deliver)) : 'none';
          const outcome: Outcome = { phone, browsers: browsers.length, finished: s?.finished ?? 'every' };
          const key = `${p}/${note.id}`;
          if (person && (yield* sent.noteSent(key)) === undefined) {
            yield* Effect.tryPromise({
              try: async () => {
                await t3.ready([p]);
                const chat = t3.activity(p)?.chats.find((c) => c.thread === note.thread)?.title ?? '';
                const url = note.link || (note.thread && t3.threadLink(p, note.thread)) || (page?.(p) ?? '');
                const ping = notePing(p, person, note, chat, url);
                const message = noteMessage(ping, note);
                for (const sub of browsers) {
                  await webPush({ person, endpoint: sub.endpoint, case: `note/${note.id}`, message });
                }
                if (phone === 'sent') await deliver?.(ping);
                return ping;
              },
              catch: (error) => new WatchFailed({ message: whyOf(error) }),
            }).pipe(
              // the phone's history is written by its sender; a note to browsers alone is written here
              Effect.tap((ping) =>
                phone !== 'sent' && browsers.length ? settings.record(ping, [true, '']) : Effect.void,
              ),
              wide('hub.push.note', { agent: p }),
            );
            yield* sent.setNoteSent(key, note.created);
            if (note.thread) yield* sent.setNotedAt(note.thread, note.created);
          }
          yield* Effect.tryPromise({
            try: async () => notes?.taken(p, note.id, outcome),
            catch: (error) => new WatchFailed({ message: whyOf(error) }),
          });
        });

      const look = (p: string, at: number): Effect.Effect<void, WatchFailed> =>
        Effect.gen(function* looking() {
          // before the chats: a finished run whose chat sent a note is not pushed again
          // an agent that does not answer says so below; one without notes yet has none
          const waiting = notes ? yield* Effect.promise(() => notes.pending(p).catch((): Note[] => [])) : [];
          for (const note of waiting) yield* carry(p, note);
          const mark = yield* sent.pingMark(p, at);
          const mine = jobs.get(p) ?? new Map<string, Job>();
          jobs.set(p, mine);
          // the first read of a process goes back to before the jobs the last one left settling
          const held = read.has(p) || !mark ? undefined : yield* sent.heldRuns(p);
          const from = held !== undefined && held < epochMs(mark?.runs ?? '') ? iso(held - 1) : (mark?.runs ?? '');
          const w = yield* Effect.tryPromise({
            try: () =>
              t3.watch(p, {
                mark: mark ? { ...mark, runs: from } : null,
                jobs: [...mine].map(([tid, j]) => ({ tid, rid: j.rid, projId: j.projId, start: j.start })),
              }),
            catch: (error) => new WatchFailed({ message: whyOf(error) }),
          });
          if (w.start) {
            yield* sent.setPingMark(p, w.start); // start from now: no backlog
            t3.environment(p); // an asked agent answers its ids behind this, so its first ping links to the chat
            read.add(p);
            return;
          }
          read.add(p);
          const s = yield* settings.settings(owner(p));
          const [runEvents, runMark] = finishedRuns(mine, w, s, at, from);
          const [reqEvents, reqMark] = newRequests(t3, w, mark?.requests ?? '');
          // only once both read cleanly: a failed poll is redone
          const reached = runMark > (mark?.runs ?? '') ? runMark : (mark?.runs ?? '');
          yield* sent.setPingMark(p, { runs: reached, requests: reqMark });
          const starts = [...mine.values()].flatMap((j) => (j.start ? [epochMs(j.start)] : []));
          yield* sent.setHeldRuns(p, starts.length ? Math.min(...starts) : undefined);
          const before = epochMs(mark?.runs ?? '');
          for (const f of runEvents) yield* emit(p, f, s, at, f.at <= before);
          for (const f of reqEvents) yield* emit(p, f, s, at, false);
        });

      const check = (p: string, at = Date.now()): Effect.Effect<void, WatchFailed> => {
        const lock = locks.get(p) ?? Semaphore.makeUnsafe(1);
        locks.set(p, lock);
        return lock.withPermit(look(p, at));
      };

      const tracked = (p: string): Effect.Effect<void> =>
        check(p).pipe(
          Effect.match({
            onSuccess: () => {
              status.set(p, 'watching');
            },
            onFailure: (e) => {
              status.set(p, e.message.slice(0, 120));
            },
          }),
        );

      return {
        status,
        jobs,
        check,
        round: (profiles) => Effect.forEach(profiles, tracked, { concurrency: 'unbounded', discard: true }),
        follow: (p) =>
          Effect.gen(function* following() {
            if (!changed) return false;
            const was = seen.get(p) ?? '';
            const state = yield* Effect.tryPromise(() => changed(p, was)).pipe(Effect.orElseSucceed(() => undefined));
            if (state === undefined) return false; // unreachable, or an agent not updated yet: the poll covers it
            if (state !== was) {
              seen.set(p, state);
              yield* tracked(p);
            }
            return true;
          }),
      };
    });
  }

  static layer(options: WatcherOptions): Layer.Layer<PushWatcherService, never, PushService | PushSentService> {
    return Layer.effect(PushWatcherService, PushWatcherService.make(options));
  }
}
