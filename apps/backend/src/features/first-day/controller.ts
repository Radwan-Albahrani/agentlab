// Home's first day card and its repository picker: the signed-in person's own, and their own agent's only.
import { asString as str } from '@agentlab/platform/utils/json';
import { isHostAgent } from '@agentlab/platform/cluster';
import { Context, Effect, Layer } from 'effect';
import { FIRST_DAY_STEPS } from '@agentlab/core/hub-first-day';
import { RepoAdd } from '@agentlab/core/first-day';
import { Refusal } from '@/core/answer.ts';
import { mine, OWN, person, route, shownProfiles, type Route, type View } from '@/features/display/index.ts';
import { FirstDayService, type Reach } from './service.ts';

const AGENT = '([\\w-]+)';

const reachOf = (v: View, who: string): Reach => ({
  device: v.services.push.subscriptions(v.ctx.viewer.email).length > 0,
  iphone: v.services.bark.url ? Boolean(v.services.push.settings(who).device_key) : null,
});

export class FirstDayController extends Context.Service<FirstDayController, { readonly routes: readonly Route[] }>()(
  'agentlab/first-day/FirstDayController',
  {
    make: Effect.gen(function* make() {
      const service = yield* FirstDayService;
      const card = (v: View) => {
        const who = person(v.ctx);
        // the host agent's workspace is the machine's own: nothing to set up there
        const agent = who
          ? shownProfiles(v.ctx).find((p) => mine(v.ctx, p) && !isHostAgent(v.ctx.cluster, p))
          : undefined;
        if (!agent) return service.card('', '', { device: false, iphone: null }, Effect.succeed(undefined));
        const ask = Effect.tryPromise(() => v.services.agents.get(agent, 'firstDay', {})).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        return service.card(who, agent, reachOf(v, who), ask);
      };
      return {
        routes: [
          route('GET', '/api/first-day', 'overview.needs', card),
          route('POST', '/api/first-day/skip', 'overview.needs', (v, _m, b) => {
            const step = FIRST_DAY_STEPS.find((s) => s === str(b['step']));
            const who = person(v.ctx);
            if (!step || !who) throw new Refusal('That is not a step to skip.');
            return Effect.as(service.skip(who, step), 'Skipped.');
          }),
          route('GET', `/api/agents/${AGENT}/repos`, OWN(), (v, m) => v.services.agents.get(m[0] ?? '', 'repos', {})),
          // '' when they are on their way; a word is why not
          route('POST', `/api/agents/${AGENT}/repos`, OWN(), (v, m, b) => {
            const asked = RepoAdd.safeParse(b);
            if (!asked.success) throw new Refusal('Those are not repositories to add.');
            return Effect.map(
              Effect.promise(() => v.services.agents.post(m[0] ?? '', 'addRepos', asked.data)),
              (out) => out.message,
            );
          }),
        ],
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
