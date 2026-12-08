// The hub's sign-in states and onboarding (the owner's routes: the app checks who calls before these).
import type { FastifyInstance } from 'fastify';
import { Context, Effect, Layer } from 'effect';
import { accounts } from '@agentlab/core/accounts';
import { refuse, serve } from '@agentlab/platform/rpc/fastify';
import { SignInsService } from './service.ts';

export class SignInsController extends Context.Service<
  SignInsController,
  { readonly routes: (app: FastifyInstance) => void }
>()('agentlab/sign-ins/SignInsController', {
  make: Effect.gen(function* make() {
    const signIns = yield* SignInsService;
    return {
      routes: (app) => {
        serve(app, accounts.state, async (input) => {
          const state = await Effect.runPromise(
            signIns.stateOf(input.p).pipe(Effect.catchTag('NoSuchSignIn', () => Effect.succeed(undefined))),
          );
          if (!state) throw refuse(404, 'no such sign-in');
          return state;
        });
        serve(app, accounts.onboarding, () => Effect.runPromise(signIns.onboarding));
        serve(app, accounts.finishOnboarding, async () => {
          const why = await Effect.runPromise(signIns.finishOnboarding);
          if (why) throw refuse(409, why);
          return Effect.runPromise(signIns.onboarding);
        });
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
