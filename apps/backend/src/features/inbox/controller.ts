// The person's own inbox: a row put off (or brought back), never an answer to it. The page counts in seconds.
import { asString as str } from '@agentlab/platform/utils/json';
import { Context, Effect, Layer } from 'effect';
import { route, type Route } from '@/entry/hub/routes.ts';
import { answered } from '@/core/answer.ts';

export class InboxController extends Context.Service<InboxController, { readonly routes: readonly Route[] }>()(
  'agentlab/inbox/InboxController',
  {
    make: Effect.sync(() => ({
      routes: [
        route('POST', '/api/inbox/snooze', 'overview.needs', (v, _m, b) =>
          answered(
            'hub.inbox.snooze',
            v.hub.inbox.snooze(v.ctx.viewer.email, str(b['key']), Math.trunc((Number(b['until']) || 0) * 1000)),
          ),
        ),
      ],
    })),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
