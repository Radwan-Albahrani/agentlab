// The usage window pings on this agent: what the keepalive feature asks of it (T3's providers and their quick tier, the
// sign-ins, the account pool's usage data, the headless model call) and its services.
import type { Queue } from 'bullmq';
import { Effect, type Context } from 'effect';
import { levelOf } from '@agentlab/core/models';
import { HEADLESS } from '@/features/chats/index.ts';
import {
  isOn,
  KeepaliveController,
  KeepaliveJobs,
  KeepaliveLayer,
  KeepaliveService,
  rollingOf,
  turn,
  type Deps,
} from '@/features/keepalive/index.ts';
import type { Ctx } from './ctx.ts';
import type { AppFeatures } from './layers.ts';

export interface Keepalive {
  service: Context.Service.Shape<typeof KeepaliveService>;
  jobs: Context.Service.Shape<typeof KeepaliveJobs>;
  controller: Context.Service.Shape<typeof KeepaliveController>;
}

export function keepaliveDeps(ctx: Ctx, app: AppFeatures): Deps {
  return {
    now: () => ctx.now() * 1000,
    enabled: () => isOn(ctx.paths.settings),
    save: (on) => {
      turn(ctx.paths.settings, on);
    },
    providers: async () => {
      const resolved = await Effect.runPromise(ctx.t3.client().providers);
      return resolved
        .filter((r) => HEADLESS.includes(r.driver))
        .map((r) => ({
          instance: r.instance,
          driver: r.driver,
          model: r.tiers.quick.model,
          level: levelOf(r.tiers.quick, 'lowest'), // the lowest effort the quick tier's model offers
        }));
    },
    signedIn: async (driver) => {
      const { flow } = rollingOf(driver);
      return flow ? (await app.signIns.signIns.status(flow)).signedIn : true;
    },
    resetAt: async (driver) => {
      const { flow, label } = rollingOf(driver);
      const pool = await Effect.runPromise(app.signIns.pool.state);
      const now = ctx.now();
      const windows = pool.accounts
        .filter((acc) => acc.provider === flow && !acc.disabled && !acc.problem)
        .toSorted((x, y) => Number(y.current) - Number(x.current)) // the account requests go to first
        .flatMap((acc) => acc.windows.filter((w) => w.label === label));
      return windows.find((w) => w.resetsAt !== null && w.resetsAt > now)?.resetsAt ?? null;
    },
    call: (p, prompt) => Effect.runPromise(app.chatsTriage.call(p.driver, p.model, p.level, prompt)),
    warn: (message) => {
      ctx.log.warn(message);
    },
  };
}

export function keepaliveOf(ctx: Ctx, app: AppFeatures, queue: Queue): Keepalive {
  const layer = KeepaliveLayer(keepaliveDeps(ctx, app), queue);
  return Effect.runSync(
    Effect.gen(function* keepalive() {
      return {
        service: yield* KeepaliveService,
        jobs: yield* KeepaliveJobs,
        controller: yield* KeepaliveController,
      };
    }).pipe(Effect.provide(layer)),
  );
}
