// The hub's Accounts page, its buttons, the sign-in states and onboarding (the owner's routes: the app checks who calls
// before these).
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
        serve(app, accounts.page, () => Effect.runPromise(signIns.page));
        serve(app, accounts.act, async (input) => {
          const done = await Effect.runPromise(
            signIns.act(input).pipe(Effect.catchTag('UnknownAction', (refused) => Effect.succeed(refused))),
          );
          if (typeof done !== 'string') throw refuse(400, done.message);
          return { message: done };
        });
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
