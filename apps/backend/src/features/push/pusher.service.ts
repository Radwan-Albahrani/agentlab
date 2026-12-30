// A look for each person with a web push subscription or a linked iPhone at the cases waiting on them: a case that was
// not waiting at the last look becomes one `web-push` job per device and a `bark` job for the phone. The cases seen are
// kept (hub.db), so a case that began waiting while the hub was down still goes out; a person's first look ever starts
// from what waits now: no backlog. A look is made when something changed (a change event) and by a short sweep for the
// sources that tell nothing.
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import { whyOf } from '@/core/errors.ts';
import { PushFailed } from './errors.ts';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import type { PushBackground } from './jobs.ts';
import { PushService } from './service.ts';
import { PushSentService } from './sent.service.ts';
import { ping } from './utils/bark.ts';
import type { Message } from './utils/types.ts';

export const SWEEP_MS = 2 * SECOND_MS; // between looks nothing prompted
const LOOKED = ''; // kept beside the cases: the person has been looked at, so an empty list is no first look

export type Cases = Record<string, Message>; // {case key: {title, body, url}}

export interface PusherOptions {
  background: PushBackground;
  cases: (person: string) => Promise<Cases>; // what waits on the person now
  link?: (path: string) => string; // a case's page as the iPhone opens it; none when no Bark server is set up
}

export interface PusherApi {
  // one look for everyone; one person's failure never stops the others' (`onError` is told of it)
  round(onError: (person: string, error: PushFailed) => void): Effect.Effect<void>;
  check(person: string): Effect.Effect<void, PushFailed>;
}

export class PushPusherService extends Context.Service<PushPusherService, PusherApi>()(
  'agentlab/push/PushPusherService',
) {
  static make(options: PusherOptions): Effect.Effect<PusherApi, never, PushService | PushSentService> {
    return Effect.gen(function* pusher() {
      const { background, cases, link } = options;
      const push = yield* PushService;
      const sent = yield* PushSentService;
      const looked = new Set<string>(); // the people looked at since the hub started

      // one notification to each of the person's devices
      const send = (person: string, key: string, message: Message): Effect.Effect<void, PushFailed> =>
        Effect.gen(function* sending() {
          const subscriptions = yield* push.subscriptions(person);
          yield* Effect.forEach(
            subscriptions,
            (sub) =>
              Effect.tryPromise({
                try: () => background.webPush({ person, endpoint: sub.endpoint, case: key, message, waits: true }),
                catch: (error) => new PushFailed({ message: whyOf(error) }),
              }),
            { discard: true },
          );
          if (!link) return;
          const s = yield* push.settings(person);
          if (s.muted || !s.device_key || s.reregister) return;
          const phone = ping({
            person,
            title: `✋ ${String(message['title'])}`,
            body: String(message['body']),
            level: 'timeSensitive',
            group: key.split('/')[0] ?? 'agents',
            kind: 'ask',
            url: link(String(message['url'])),
            at: Date.now(),
            waiting: key,
          });
          yield* Effect.tryPromise({
            try: () => background.bark(phone),
            catch: (error) => new PushFailed({ message: whyOf(error) }),
          });
        }).pipe(wide('hub.push.case', { person, case: key }));

      const check = (person: string): Effect.Effect<void, PushFailed> =>
        Effect.gen(function* checking() {
          const now = yield* Effect.tryPromise({
            try: () => cases(person),
            catch: (error) => new PushFailed({ message: whyOf(error) }),
          });
          const keys = Object.keys(now);
          const kept = yield* sent.webPushSeen(person);
          const first = !looked.has(person) && kept.length === 0;
          const before = first ? new Set(keys) : new Set(kept);
          looked.add(person);
          for (const key of keys.filter((k) => !before.has(k))) {
            yield* send(person, key, { ...now[key], tag: key, badge: keys.length });
          }
          yield* sent.setWebPushSeen(person, [LOOKED, ...keys]);
        });

      return {
        check,
        round: (onError) =>
          Effect.gen(function* looking() {
            const phones = link ? yield* push.phones : [];
            const people = [...new Set([...(yield* push.people), ...phones])];
            yield* Effect.forEach(
              people,
              (person) =>
                check(person).pipe(
                  Effect.catch((error) =>
                    Effect.sync(() => {
                      onError(person, error);
                    }),
                  ),
                ),
              { discard: true },
            );
          }),
      };
    });
  }

  static layer(options: PusherOptions): Layer.Layer<PushPusherService, never, PushService | PushSentService> {
    return Layer.effect(PushPusherService, PushPusherService.make(options));
  }
}
