// The hub's nudges (for the agent's owner: the app checks who calls before these routes): the waits, and each one sent
// now, all of them sent now, cancelled or scheduled again.
import type { FastifyInstance } from 'fastify';
import { Context, Effect, Layer } from 'effect';
import { accounts } from '@agentlab/core/accounts';
import { refuse, serve } from '@agentlab/platform/rpc/fastify';
import { WaitsService } from './service.ts';

export class WaitsController extends Context.Service<
  WaitsController,
  { readonly routes: (app: FastifyInstance, nowMs: () => number) => void }
>()('agentlab/waits/WaitsController', {
  make: Effect.gen(function* make() {
    const waits = yield* WaitsService;
    const answered = (why: string) => {
      if (why) throw refuse(409, why);
      return { ok: true as const };
    };
    return {
      routes: (app, nowMs) => {
        serve(app, accounts.nudges, async () => ({ nudges: await Effect.runPromise(waits.listing(nowMs())) }));
        serve(app, accounts.nudgeNow, async (input) =>
          answered(await Effect.runPromise(waits.nudgeNow(input.run, nowMs()))),
        );
        serve(app, accounts.nudgeAll, () => Effect.runPromise(waits.nudgeAll(nowMs())));
        serve(app, accounts.nudgeCancel, async (input) =>
          answered(await Effect.runPromise(waits.cancel(input.run, 'the owner', nowMs()))),
        );
        serve(app, accounts.nudgeRestore, async (input) =>
          answered(await Effect.runPromise(waits.restore(input.run, nowMs()))),
        );
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(WaitsService.layer));
}
