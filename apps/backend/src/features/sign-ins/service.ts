// The agent's sign-ins (Claude, Codex, GitHub, Expo): whether each is signed in (cached, checked again in the
// background), each flow's state as the hub shows it, onboarding, and the account pool Claude and Codex share.
import { set, withLogger } from 'evlog/effect';
import { Context, Effect, Layer } from 'effect';
import type { Flow, LoginState, Onboarding, Pool } from '@agentlab/core/accounts';
import type { z } from 'zod';
import { connectors } from '../connectors/index.ts';
import { AgentCtx } from '../../accounts/utils/ctx.ts';
import { NoSuchSignIn } from './errors.ts';
import * as onboarding from './utils/onboarding.ts';
import * as pool from './utils/pool.ts';
import { flowOf, FLOWS, SignIns } from './utils/signin.ts';

export class SignInsService extends Context.Service<
  SignInsService,
  {
    // each flow's cached status: what the other features read
    readonly signIns: SignIns;
    readonly flow: (name: string) => Effect.Effect<Flow, NoSuchSignIn>;
    // a flow, or a connector as `mcp-<name>`: where its sign-in stands
    readonly stateOf: (name: string) => Effect.Effect<Flow | LoginState, NoSuchSignIn>;
    readonly onboarding: Effect.Effect<z.infer<typeof Onboarding>>;
    // '' when finished, else why not
    readonly finishOnboarding: Effect.Effect<string>;
    readonly pool: {
      readonly state: Effect.Effect<z.infer<typeof Pool>>;
      // when every pooled Claude account is next free (epoch seconds), undefined when one is free now
      readonly freeAt: Effect.Effect<number | undefined>;
      readonly sync: Effect.Effect<void>;
    };
  }
>()('agentlab/sign-ins/SignInsService', {
  make: Effect.gen(function* make() {
    const ctx = yield* AgentCtx;
    const signIns = new SignIns(ctx);
    const flow = (name: string) =>
      Object.hasOwn(FLOWS, name)
        ? Effect.promise(() => flowOf(ctx, signIns, name))
        : Effect.fail(new NoSuchSignIn({ name }));
    return {
      signIns,
      flow,
      stateOf: (name) => {
        const connector = name.startsWith('mcp-') ? name.slice(4) : '';
        if (connector && Object.hasOwn(connectors.load(ctx), connector))
          return Effect.promise(() => connectors.loginState(ctx, connector));
        return flow(name);
      },
      onboarding: Effect.promise(() => onboarding.state(ctx, signIns)),
      finishOnboarding: Effect.gen(function* finish() {
        const why = yield* Effect.promise(() => onboarding.finish(ctx, signIns));
        yield* set({ onboarding: { finished: why === '' } });
        return why;
      }).pipe(withLogger('sign_ins.finish_onboarding')),
      pool: {
        state: Effect.promise(() => pool.state(ctx)),
        freeAt: Effect.promise(() => pool.freeAt(ctx)),
        sync: Effect.promise(() => pool.sync(ctx)),
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
