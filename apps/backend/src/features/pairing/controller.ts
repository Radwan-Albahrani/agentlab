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
        serve(app, accounts.devices, () => Effect.runPromise(Effect.map(pairing.devices, (devices) => ({ devices }))));
        serve(app, accounts.revokeDevice, (input) =>
          Effect.runPromise(
            Effect.flatMap(pairing.revoke(input.id), (why) =>
              why ? Effect.fail(refuse(why === NO_DEVICE ? 404 : 502, why)) : Effect.succeed({ ok: true as const }),
            ),
          ),
        );
        serve(app, accounts.pair, (input) => Effect.runPromise(pairing.pair(input.kind, input.label, input.host)));
        serve(app, accounts.browserSession, (input) =>
          Effect.runPromise(Effect.map(pairing.browserSession(input), (cookies) => ({ cookies }))),
        );
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(PairingService.layer));
}
