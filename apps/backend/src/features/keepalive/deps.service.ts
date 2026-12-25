// What the usage window pings ask of this agent: T3's providers and their quick tier, the sign-ins, the account pool's
// usage data, the headless model call and the switch's file.
import { levelOf } from '@agentlab/core/models';
import { Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { Runner } from '@/core/runner.ts';
import { ChatsTriageService, HEADLESS } from '@/features/chats/index.ts';
import { SignInsService } from '@/features/sign-ins/index.ts';
import { isOn, turn, type Deps, type Provider } from './utils/keepalive.ts';
import { rollingOf, UNKNOWN, usageOf } from './utils/plan.ts';

export class KeepaliveDepsService extends Context.Service<KeepaliveDepsService, Deps>()(
  'agentlab/keepalive/KeepaliveDepsService',
  {
    make: Effect.gen(function* make() {
      const ctx = yield* AgentCtx;
      const run = (yield* Runner).promise;
      const signIns = yield* SignInsService;
      const triage = yield* ChatsTriageService;
      // a provider's accounts in the pool that the owner hasn't paused; none: it goes by its own sign-in
      const pooled = async (driver: string) => {
        const { flow } = rollingOf(driver);
        const { accounts } = await run(signIns.pool.state);
        return accounts.filter((a) => a.provider === flow && !a.disabled);
      };
      const inPool = async (p: Provider) => (await pooled(p.driver)).find((a) => a.name === p.account);
      return {
        now: () => Date.now(),
        enabled: () => isOn(ctx.paths.settings),
        save: (on) => {
          turn(ctx.paths.settings, on);
        },
        providers: async () => {
          const resolved = await run(ctx.t3.client().providers);
          const out: Provider[] = [];
          for (const r of resolved.filter((one) => HEADLESS.includes(one.driver))) {
            const names = (await pooled(r.driver)).map((a) => a.name);
            for (const account of names.length ? names : [''])
              out.push({
                instance: r.instance,
                account,
                driver: r.driver,
                model: r.tiers.quick.model,
                level: levelOf(r.tiers.quick, 'lowest'), // the lowest effort the quick tier's model offers
              });
          }
          return out;
        },
        signedIn: async (p) => {
          if (p.account) return (await inPool(p))?.problem === '';
          const { flow } = rollingOf(p.driver);
          return flow ? (await signIns.signIns.status(flow)).signedIn : true;
        },
        usage: async (p) => (p.account ? usageOf(await inPool(p), rollingOf(p.driver).label, Date.now()) : UNKNOWN),
        call: (p, prompt) => {
          const aim = p.account ? signIns.pool.aimedAt(rollingOf(p.driver).flow, p.account) : undefined;
          return run(triage.call(p.driver, p.model, p.level, prompt, [], aim));
        },
        warn: (message) => {
          ctx.log.warn(message);
        },
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
