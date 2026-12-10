// What the senders have already sent or seen, kept so a restart neither repeats a push nor starts from nothing: the
// cases waiting at the last look (web push), each agent's watermarks and each chat's last ping (phone pings), and the
// homelab notices sent. Senders count in seconds; hub.db keeps ms.
import { emailKey } from '@agentlab/core/person-rules';
import { Context, Effect, Layer } from 'effect';
import { HubBase } from '@/core/base.ts';
import { PushSentRepository } from './sent.repository.ts';
import { iso, ms } from './utils/marks.ts';
import type { Mark } from './utils/api.ts';

const WEB_PUSH = 'web-push:'; // + the person's email
const RUNS = 'ping-runs';
const REQUESTS = 'ping-requests';
const THREAD = 'ping-thread';
const ALERT = 'alert';
const THREADS_KEPT = 500;
const ALERTS_KEPT = 200;
export const MARK_FRESH_S = 24 * 3600; // a watermark older than this is a long outage: pings start from now, no backlog

export class PushSentService extends Context.Service<
  PushSentService,
  {
    readonly webPushSeen: (email: string) => Effect.Effect<string[]>; // the cases that waited at the person's last look
    readonly setWebPushSeen: (email: string, cases: readonly string[]) => Effect.Effect<void>;
    // undefined: none, or too old to catch up from
    readonly pingMark: (agent: string, nowS: number) => Effect.Effect<Mark | undefined>;
    readonly setPingMark: (agent: string, mark: Mark) => Effect.Effect<void>;
    readonly pingedAt: (thread: string) => Effect.Effect<number | undefined>; // seconds
    readonly setPingedAt: (thread: string, seconds: number) => Effect.Effect<void>;
    // `at`: the newest notice sent (seconds)
    readonly alertsSent: Effect.Effect<{ at: number | undefined; ids: Set<string> }>;
    // notice ids with their times (seconds)
    readonly addAlerts: (sent: readonly { id: string; at: number }[]) => Effect.Effect<void>;
  }
>()('agentlab/push/PushSentService', {
  make: Effect.gen(function* make() {
    const { now } = yield* HubBase;
    const repo = yield* PushSentRepository;
    return {
      webPushSeen: (email) => repo.keys(`${WEB_PUSH}${emailKey(email)}`),
      setWebPushSeen: (email, cases) => repo.replace(`${WEB_PUSH}${emailKey(email)}`, cases, now()),
      pingMark: (agent, nowS) =>
        Effect.gen(function* marking() {
          const runs = yield* repo.at(RUNS, agent);
          const requests = yield* repo.at(REQUESTS, agent);
          if (runs === undefined || requests === undefined) return undefined;
          // time 0: nothing seen yet (a new agent), so the first run is still caught
          const newest = Math.max(runs, requests);
          if (newest > 0 && nowS - newest / 1000 > MARK_FRESH_S) return undefined;
          return { runs: iso(runs), requests: iso(requests) };
        }),
      setPingMark: (agent, mark) =>
        Effect.gen(function* marking() {
          yield* repo.put(RUNS, agent, ms(mark.runs));
          yield* repo.put(REQUESTS, agent, ms(mark.requests));
        }),
      pingedAt: (thread) => Effect.map(repo.at(THREAD, thread), (at) => (at === undefined ? undefined : at / 1000)),
      setPingedAt: (thread, seconds) =>
        Effect.gen(function* pinging() {
          yield* repo.put(THREAD, thread, Math.trunc(seconds * 1000));
          yield* repo.prune(THREAD, THREADS_KEPT);
        }),
      alertsSent: Effect.gen(function* alerts() {
        const newest = yield* repo.newest(ALERT);
        return { at: newest === undefined ? undefined : newest / 1000, ids: new Set(yield* repo.keys(ALERT)) };
      }),
      addAlerts: (sent) =>
        Effect.gen(function* adding() {
          for (const n of sent) yield* repo.put(ALERT, n.id, Math.trunc(n.at * 1000));
          yield* repo.prune(ALERT, ALERTS_KEPT);
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(PushSentRepository.layer));
}
