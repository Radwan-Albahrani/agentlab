// The person's own notifications: this browser's web push subscription, and their iPhone (Bark) settings page.
import { asString as str } from '@agentlab/platform/utils/json';
import { Context, Effect, Layer } from 'effect';
import { route, type Route } from '@/entry/hub/routes.ts';
import { Answer } from '@/core/answer.ts';
import { notification, notifications } from './utils/notifications.ts';

export class PushController extends Context.Service<PushController, { readonly routes: readonly Route[] }>()(
  'agentlab/push/PushController',
  {
    make: Effect.gen(function* make() {
      const answer = yield* Answer;
      return {
        routes: [
          route('GET', '/api/push', 'overview.needs', (v) => ({
            key: v.hub.webpush.publicKey(),
            devices: v.hub.push.subscriptions(v.ctx.viewer.email).length,
          })),
          route('GET', '/api/notifications', 'page.notifications', (v) => notifications(v)),
          route(
            'POST',
            '/api/notify/(test|mute|encrypt|minutes|enckey|key|unlink|alert)',
            'page.notifications',
            (v, m, b) => notification(v.hub, v.ctx, m[0] ?? '', b),
          ),
          // this browser's push subscription, the signed-in person's own
          route('POST', '/api/push/(subscribe|unsubscribe)', 'overview.needs', (v, m, b) =>
            m[0] === 'subscribe'
              ? Effect.runPromise(
                  answer.answered('hub.push.subscribe', v.hub.push.subscribe(v.ctx.viewer.email, b['subscription'])),
                )
              : v.hub.push.unsubscribe(v.ctx.viewer.email, str(b['endpoint'])),
          ),
        ],
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(Answer.layer));
}
