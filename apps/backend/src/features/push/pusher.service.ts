// A look for each person with a web push subscription at the cases waiting on them: a case that was not waiting at the
// last look becomes one `web-push` job per device. The cases seen are kept (hub.db), so a case that began waiting while
// the hub was down still goes out; a person's first look in a run with nothing kept starts from what waits now: no
// backlog. A look is made when something changed (a change event) and by a slow sweep for the sources that tell
// nothing yet.
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import { whyOf } from '@/utils/errors.ts';
import { PushFailed } from './errors.ts';
import type { PushBackground } from './jobs.ts';
import { PushService } from './service.ts';
import { SentService } from './sent.service.ts';
import type { Message } from './webpush.client.ts';

export const SWEEP = 30; // s between looks nothing prompted

export type Cases = Record<string, Message>; // {case key: {title, body, url}}

export interface PusherOptions {
  background: PushBackground;
  cases: (person: string) => Promise<Cases>; // what waits on the person now
}

export interface PusherApi {
  // one look for everyone; one person's failure never stops the others' (`onError` is told of it)
  round(onError: (person: string, error: PushFailed) => void): Effect.Effect<void>;
  check(person: string): Effect.Effect<void, PushFailed>;
}

export class Pusher extends Context.Service<Pusher, PusherApi>()('agentlab/push/Pusher') {
  static layer(options: PusherOptions): Layer.Layer<Pusher, never, PushService | SentService> {
    return Layer.effect(
      Pusher,
      Effect.gen(function* pusher() {
        const { background, cases } = options;
        const push = yield* PushService;
        const sent = yield* SentService;
        const looked = new Set<string>(); // the people looked at since the hub started

        // one notification to each of the person's devices
        const send = (person: string, key: string, message: Message): Effect.Effect<void, PushFailed> =>
          Effect.forEach(
            push.subscriptions(person),
            (sub) =>
              Effect.tryPromise({
                try: () => background.webPush({ person, endpoint: sub.endpoint, case: key, message }),
                catch: (error) => new PushFailed({ message: whyOf(error) }),
              }),
            { discard: true },
          ).pipe(wide('hub.push.case', { person, case: key }));

        const check = (person: string): Effect.Effect<void, PushFailed> =>
          Effect.gen(function* checking() {
            const now = yield* Effect.tryPromise({
              try: () => cases(person),
              catch: (error) => new PushFailed({ message: whyOf(error) }),
            });
            const keys = Object.keys(now);
            const kept = sent.webPushSeen(person);
            const first = !looked.has(person) && kept.length === 0;
            const before = first ? new Set(keys) : new Set(kept);
            looked.add(person);
            for (const key of keys.filter((k) => !before.has(k))) {
              yield* send(person, key, { ...now[key], tag: key, badge: keys.length });
            }
            sent.setWebPushSeen(person, keys);
          });

        return Pusher.of({
          check,
          round: (onError) =>
            Effect.forEach(
              push.people(),
              (person) =>
                check(person).pipe(
                  Effect.catch((error) =>
                    Effect.sync(() => {
                      onError(person, error);
                    }),
                  ),
                ),
              { discard: true },
            ),
        });
      }),
    );
  }
}
