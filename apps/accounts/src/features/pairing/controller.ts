// The hub's devices and pairing (the owner's routes, and the gate's browser sign-in: the app checks the key first).
import type { FastifyInstance } from 'fastify';
import { Context, Effect, Layer } from 'effect';
import { accounts } from '@agentlab/core/accounts';
import { refuse, serve } from '@agentlab/platform/rpc/fastify';
import { PairingService } from './service.ts';
import { NO_DEVICE } from './utils/pairing.ts';

export class PairingController extends Context.Service<
  PairingController,
  { readonly routes: (app: FastifyInstance) => void }
>()('agentlab/pairing/PairingController', {
  make: Effect.gen(function* make() {
    const pairing = yield* PairingService;
    return {
      routes: (app) => {
        serve(app, accounts.devices, async () => ({ devices: await Effect.runPromise(pairing.devices) }));
        serve(app, accounts.revokeDevice, async (input) => {
          const why = await Effect.runPromise(pairing.revoke(input.id));
          if (why) throw refuse(why === NO_DEVICE ? 404 : 502, why);
          return { ok: true as const };
        });
        serve(app, accounts.pair, (input) => Effect.runPromise(pairing.pair(input.kind, input.label, input.host)));
        serve(app, accounts.browserSession, async (input) => ({
          cookies: await Effect.runPromise(pairing.browserSession(input)),
        }));
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(PairingService.layer));
}
