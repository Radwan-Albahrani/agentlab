// The ping loop: reads each agent's T3 database (the host agent's through its Accounts app) and pings its owner once per
// finished top-level chat or pending request. It senses; each ping it decides on is a `bark` job for their iPhone and a
// `web-push` job per browser in the hub's queue, which delivers them.
import type { Note, Outcome } from '@agentlab/core/notify';
import { wide } from '@agentlab/platform/log/wide';
import { HOUR_MS, epochMs } from '@agentlab/platform/utils/time';
import { Context, Effect, Layer } from 'effect';
import type { T3ActivityApi } from '@/features/chats/index.ts';
import { whyOf } from '@/core/errors.ts';
import { WatchFailed } from './errors.ts';
import { PushService } from './service.ts';
import { PushSentService } from './sent.service.ts';
import type { BarkSettings } from './utils/settings.ts';
import type { Ping } from './utils/types.ts';
import type { WebPushData } from './jobs.ts';
import { noteMessage, notePing, phoneFor } from './utils/note.ts';
import {
  HOURLY_CAP,
  PER_THREAD_GAP_MS,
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
}

export interface WatcherApi {
  readonly status: ReadonlyMap<string, string>; // agent -> 'watching' or what went wrong
  readonly jobs: ReadonlyMap<string, ReadonlyMap<string, Job>>; // agent -> {thread: job running or settling}
  // one look at each agent; one agent's failure never stops the others'
  round(profiles: string[]): Effect.Effect<void>;
  check(p: string, at?: number): Effect.Effect<void, WatchFailed>;
}

export class PushWatcherService extends Context.Service<PushWatcherService, WatcherApi>()(
  'agentlab/push/PushWatcherService',
) {
  static make(options: WatcherOptions): Effect.Effect<WatcherApi, never, PushService | PushSentService> {
    return Effect.gen(function* watcher() {
      const { t3, owner, deliver, webPush, notes, page } = options;
      const settings = yield* PushService;
      const sent = yield* PushSentService; // each agent's watermarks and each chat's last ping, kept across restarts
      const status = new Map<string, string>();
      const jobs = new Map<string, Map<string, Job>>(); // agent -> {thread: job running or settling}
      const hour = new Map<string, number[]>(); // person -> their pings in the last hour

      const emit = (p: string, f: Found, s: BarkSettings, at: number): Effect.Effect<void, WatchFailed> =>
        Effect.gen(function* emitting() {
          const person = owner(p);
          if (!person) return;
          if (f.kind === 'done' || f.kind === 'stopped') {
            if (s.finished === 'agent') return; // the agent says when
            const noted = yield* sent.notedAt(f.tid);
            if (noted !== undefined && f.since && noted >= epochMs(f.since)) return; // it already did: never twice
          }
          // no phone linked, muted, or one Bark has no push token for, and no browser: nothing to send, nothing logged
          const phone = !s.muted && s.device_key && !s.reregister ? deliver : undefined;
          const browsers = yield* settings.subscriptions(person);
          if (!phone && !browsers.length) return;
          const recent = (hour.get(person) ?? []).filter((t) => at - t < HOUR_MS);
          hour.set(person, recent);
          if (recent.length >= HOURLY_CAP) return;
          if (
            (f.kind === 'done' || f.kind === 'stopped') &&
            at - ((yield* sent.pingedAt(f.tid)) ?? 0) < PER_THREAD_GAP_MS
          )
            return;
          yield* sent.setPingedAt(f.tid, at);
          recent.push(at);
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

      const check = (p: string, at = Date.now()): Effect.Effect<void, WatchFailed> =>
        Effect.gen(function* checking() {
          // before the chats: a finished run whose chat sent a note is not pushed again
          // an agent that does not answer says so below; one without notes yet has none
          const waiting = notes ? yield* Effect.promise(() => notes.pending(p).catch((): Note[] => [])) : [];
          for (const note of waiting) yield* carry(p, note);
          const mark = yield* sent.pingMark(p, at);
          const mine = jobs.get(p) ?? new Map<string, Job>();
          jobs.set(p, mine);
          const w = yield* Effect.tryPromise({
            try: () =>
              t3.watch(p, {
                mark: mark ?? null,
                jobs: [...mine].map(([tid, j]) => ({ tid, rid: j.rid, projId: j.projId, start: j.start })),
              }),
            catch: (error) => new WatchFailed({ message: whyOf(error) }),
          });
          if (w.start) {
            yield* sent.setPingMark(p, w.start); // start from now: no backlog
            t3.environment(p); // an asked agent answers its ids behind this, so its first ping links to the chat
            return;
          }
          const s = yield* settings.settings(owner(p));
          const [runEvents, runMark] = finishedRuns(mine, w, s, at, mark?.runs ?? '');
          const [reqEvents, reqMark] = newRequests(t3, w, mark?.requests ?? '');
          // only once both read cleanly: a failed poll is redone
          yield* sent.setPingMark(p, { runs: runMark, requests: reqMark });
          for (const f of [...runEvents, ...reqEvents]) yield* emit(p, f, s, at);
        });

      return {
        status,
        jobs,
        check,
        round: (profiles) =>
          Effect.forEach(
            profiles,
            (p) =>
              check(p).pipe(
                Effect.match({
                  onSuccess: () => {
                    status.set(p, 'watching');
                  },
                  onFailure: (e) => {
                    status.set(p, e.message.slice(0, 120));
                  },
                }),
              ),
            { discard: true },
          ),
      };
    });
  }

  static layer(options: WatcherOptions): Layer.Layer<PushWatcherService, never, PushService | PushSentService> {
    return Layer.effect(PushWatcherService, PushWatcherService.make(options));
  }
}
