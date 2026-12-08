// What the senders have already sent or seen, kept so a restart neither repeats a push nor starts from nothing: the
// cases waiting at the last look (web push), each agent's watermarks and each chat's last ping (phone pings), and the
// homelab notices sent. Senders count in seconds; hub.db keeps ms.
import { Context, Effect, Layer } from 'effect';
import { HubBase } from '../../hub/utils/base.ts';
import { SentRepository } from './repository.ts';
import { iso, ms } from './utils/marks.ts';

const WEB_PUSH = 'web-push:'; // + the person's email
const RUNS = 'ping-runs';
const REQUESTS = 'ping-requests';
const THREAD = 'ping-thread';
const ALERT = 'alert';
const THREADS_KEPT = 500;
const ALERTS_KEPT = 200;
export const MARK_FRESH_S = 24 * 3600; // a watermark older than this is a long outage: pings start from now, no backlog

export interface Mark {
  runs: string; // the ISO time of the last finished run seen
  requests: string; // and of the last request
}

export interface SentApi {
  webPushSeen(email: string): string[]; // the cases that waited at the person's last look
  setWebPushSeen(email: string, cases: readonly string[]): void;
  pingMark(agent: string, nowS: number): Mark | undefined; // undefined: none, or too old to catch up from
  setPingMark(agent: string, mark: Mark): void;
  pingedAt(thread: string): number | undefined; // seconds
  setPingedAt(thread: string, seconds: number): void;
  alertsSent(): { at: number | undefined; ids: Set<string> }; // `at`: the newest notice sent (seconds)
  addAlerts(sent: readonly { id: string; at: number }[]): void; // notice ids with their times (seconds)
}

export class SentService extends Context.Service<SentService, SentApi>()('hub/SentService') {
  static readonly layer = Layer.effect(
    SentService,
    Effect.gen(function* sent() {
      const { now } = yield* HubBase;
      const repo = yield* SentRepository;
      return {
        webPushSeen: (email) => repo.keys(`${WEB_PUSH}${email.toLowerCase()}`),
        setWebPushSeen: (email, cases) => {
          repo.replace(`${WEB_PUSH}${email.toLowerCase()}`, cases, now());
        },
        pingMark: (agent, nowS) => {
          const runs = repo.at(RUNS, agent);
          const requests = repo.at(REQUESTS, agent);
          if (runs === undefined || requests === undefined) return undefined;
          // time 0: nothing seen yet (a new agent), so the first run is still caught
          const newest = Math.max(runs, requests);
          if (newest > 0 && nowS - newest / 1000 > MARK_FRESH_S) return undefined;
          return { runs: iso(runs), requests: iso(requests) };
        },
        setPingMark: (agent, mark) => {
          repo.put(RUNS, agent, ms(mark.runs));
          repo.put(REQUESTS, agent, ms(mark.requests));
        },
        pingedAt: (thread) => {
          const at = repo.at(THREAD, thread);
          return at === undefined ? undefined : at / 1000;
        },
        setPingedAt: (thread, seconds) => {
          repo.put(THREAD, thread, Math.trunc(seconds * 1000));
          repo.prune(THREAD, THREADS_KEPT);
        },
        alertsSent: () => {
          const newest = repo.newest(ALERT);
          return { at: newest === undefined ? undefined : newest / 1000, ids: new Set(repo.keys(ALERT)) };
        },
        addAlerts: (sent) => {
          for (const n of sent) repo.put(ALERT, n.id, Math.trunc(n.at * 1000));
          repo.prune(ALERT, ALERTS_KEPT);
        },
      };
    }),
  );
}
