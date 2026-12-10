// What the converted features reach beyond themselves: the parts of the Docket service that are not on Effect yet (runs,
// notices, people, companions), and each other across the layers (a board's change reaches its issues). It is the
// legacy context, resolved when used because it is made from these very services; `sync` and `promise` run what the
// context holds as an Effect, and `services` are the converted features' own. It goes away with the last part that
// still works through the Ctx.
import { Context, Effect, Layer } from 'effect';
import type { Ctx } from './ctx.ts';

export class Outside extends Context.Service<
  Outside,
  {
    readonly sync: <A>(use: (ctx: Ctx) => A) => Effect.Effect<A>;
    readonly promise: <A>(use: (ctx: Ctx) => Promise<A>) => Effect.Effect<A>;
    readonly services: () => Ctx['services'];
  }
>()('docket/Outside') {
  // `ctx`: the legacy context, once there is one
  static layer(ctx: () => Ctx): Layer.Layer<Outside> {
    return Layer.succeed(Outside, {
      sync: (use) => Effect.sync(() => use(ctx())),
      promise: (use) => Effect.promise(() => use(ctx())),
      services: () => ctx().services,
    });
  }
}
