// What the senders have already sent or seen, kept so a restart neither repeats a push nor starts from nothing: the
// cases waiting at the last look (web push), each agent's watermarks and each chat's last ping (phone pings), and the
// homelab notices sent. Times are epoch ms.
import { emailKey } from '@agentlab/core/person-rules';
import { DAY_MS } from '@agentlab/platform/utils/time';
import { Context, Effect, Layer } from 'effect';
import { HubBase } from '@/core/base.ts';
import { PushSentRepository } from './sent.repository.ts';
import { iso, ms } from './utils/marks.ts';
import type { Mark } from './utils/api.ts';

const WEB_PUSH = 'web-push:'; // + the person's email
const RUNS = 'ping-runs';
const REQUESTS = 'ping-requests';
const HELD = 'ping-held';
const THREAD = 'ping-thread';
const ALERT = 'alert';
const NOTE = 'note'; // '<agent>/<id>': delivered, so a look that could not say so delivers nothing twice
const NOTE_THREAD = 'note-thread'; // the chat, when it last sent a note
const WATCH_ASKS = 'watch-asks:'; // + the agent
const WATCH_SINCE = 'watch-since'; // when the hub first carried an agent's watch notices
const THREADS_KEPT = 500;
const ALERTS_KEPT = 200;
const NOTES_KEPT = 500;
export const MARK_FRESH_MS = DAY_MS; // a watermark older than this is a long outage: pings start from now, no backlog

export class PushSentService extends Context.Service<
  PushSentService,
  {
    readonly webPushSeen: (email: string) => Effect.Effect<string[]>; // the cases that waited at the person's last look
    readonly setWebPushSeen: (email: string, cases: readonly string[]) => Effect.Effect<void>;
    // undefined: none, or too old to catch up from
    readonly pingMark: (agent: string, nowMs: number) => Effect.Effect<Mark | undefined>;
    readonly setPingMark: (agent: string, mark: Mark) => Effect.Effect<void>;
    // where a new process reads the runs again from: before the oldest job still settling (undefined: none is)
    readonly heldRuns: (agent: string) => Effect.Effect<number | undefined>;
    readonly setHeldRuns: (agent: string, atMs: number | undefined) => Effect.Effect<void>;
    readonly pingedAt: (thread: string) => Effect.Effect<number | undefined>;
    readonly setPingedAt: (thread: string, atMs: number) => Effect.Effect<void>;
    // when the agent's note was delivered; the chat's newest note
    readonly noteSent: (key: string) => Effect.Effect<number | undefined>;
    readonly setNoteSent: (key: string, atMs: number) => Effect.Effect<void>;
    readonly notedAt: (thread: string) => Effect.Effect<number | undefined>;
    readonly setNotedAt: (thread: string, atMs: number) => Effect.Effect<void>;
    // what the agent's watches asked at the last look and was pushed
    readonly watchAsked: (agent: string) => Effect.Effect<string[]>;
    readonly setWatchAsked: (agent: string, asks: readonly string[]) => Effect.Effect<void>;
    // the floor under an agent's watch notices: none older is pushed
    readonly watchSince: (agent: string) => Effect.Effect<number | undefined>;
    readonly setWatchSince: (agent: string, atMs: number) => Effect.Effect<void>;
    // `at`: the newest notice sent
    readonly alertsSent: Effect.Effect<{ at: number | undefined; ids: Set<string> }>;
    // notice ids with their times
    readonly addAlerts: (sent: readonly { id: string; at: number }[]) => Effect.Effect<void>;
  }
>()('agentlab/push/PushSentService', {
  make: Effect.gen(function* make() {
    const { now } = yield* HubBase;
    const repo = yield* PushSentRepository;
    return {
      webPushSeen: (email) => repo.keys(`${WEB_PUSH}${emailKey(email)}`),
      setWebPushSeen: (email, cases) => repo.replace(`${WEB_PUSH}${emailKey(email)}`, cases, now()),
      pingMark: (agent, nowMs) =>
        Effect.gen(function* marking() {
          const runs = yield* repo.at(RUNS, agent);
          const requests = yield* repo.at(REQUESTS, agent);
          if (runs === undefined || requests === undefined) return undefined;
          // time 0: nothing seen yet (a new agent), so the first run is still caught
          const newest = Math.max(runs, requests);
          if (newest > 0 && nowMs - newest > MARK_FRESH_MS) return undefined;
          return { runs: iso(runs), requests: iso(requests) };
        }),
      setPingMark: (agent, mark) =>
        Effect.gen(function* marking() {
          yield* repo.put(RUNS, agent, ms(mark.runs));
          yield* repo.put(REQUESTS, agent, ms(mark.requests));
        }),
      heldRuns: (agent) => repo.at(HELD, agent),
      setHeldRuns: (agent, atMs) => (atMs === undefined ? repo.drop(HELD, agent) : repo.put(HELD, agent, atMs)),
      pingedAt: (thread) => repo.at(THREAD, thread),
      setPingedAt: (thread, atMs) =>
        Effect.gen(function* pinging() {
          yield* repo.put(THREAD, thread, Math.trunc(atMs));
          yield* repo.prune(THREAD, THREADS_KEPT);
        }),
      noteSent: (key) => repo.at(NOTE, key),
      setNoteSent: (key, atMs) =>
        Effect.gen(function* noting() {
          yield* repo.put(NOTE, key, Math.trunc(atMs));
          yield* repo.prune(NOTE, NOTES_KEPT);
        }),
      notedAt: (thread) => repo.at(NOTE_THREAD, thread),
      setNotedAt: (thread, atMs) =>
        Effect.gen(function* noting() {
          yield* repo.put(NOTE_THREAD, thread, Math.trunc(atMs));
          yield* repo.prune(NOTE_THREAD, THREADS_KEPT);
        }),
      watchAsked: (agent) => repo.keys(`${WATCH_ASKS}${agent}`),
      setWatchAsked: (agent, asks) => repo.replace(`${WATCH_ASKS}${agent}`, asks, now()),
      watchSince: (agent) => repo.at(WATCH_SINCE, agent),
      setWatchSince: (agent, atMs) => repo.put(WATCH_SINCE, agent, Math.trunc(atMs)),
      alertsSent: Effect.gen(function* alerts() {
        const newest = yield* repo.newest(ALERT);
        return { at: newest, ids: new Set(yield* repo.keys(ALERT)) };
      }),
      addAlerts: (sent) =>
        Effect.gen(function* adding() {
          for (const n of sent) yield* repo.put(ALERT, n.id, Math.trunc(n.at));
          yield* repo.prune(ALERT, ALERTS_KEPT);
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(PushSentRepository.layer));
}
