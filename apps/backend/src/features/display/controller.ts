// The Display page: what the page shows, and the person's choices (an admin's).
import { asString as str } from '@agentlab/platform/utils/json';
import { Context, Effect, Layer } from 'effect';
import { route, type Route } from '@/entry/hub/routes.ts';
import { Answer } from '@/core/answer.ts';
import { displaySettings } from './utils/page.ts';

export class DisplayController extends Context.Service<DisplayController, { readonly routes: readonly Route[] }>()(
  'agentlab/display/DisplayController',
  {
    make: Effect.gen(function* make() {
      const answer = yield* Answer;
      return {
        routes: [
          route('GET', '/api/display', 'display', (v) => displaySettings(v.ctx)),
          route('POST', '/api/display/mode', 'display', (v, _m, b) =>
            Effect.runPromise(
              Effect.as(
                answer.answered(
                  'hub.display.set-mode',
                  v.hub.display.setMode(v.ctx.cluster, str(b['key']), b['value']),
                ),
                'Saved.',
              ),
            ),
          ),
          route('POST', '/api/display/presenting', 'display', (v, _m, b) => {
            v.hub.display.setPresenting(b['toggle'] ? !v.hub.display.load().presenting : Boolean(b['on']));
            return 'Done.';
          }),
        ],
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(Answer.layer));
}
