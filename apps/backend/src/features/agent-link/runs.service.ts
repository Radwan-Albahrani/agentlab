// What the link asks of the runs: an agent's report of a run, and what a call to an agent that gave up shows and what
// trying it again does. The one place the link reaches the runs' rules, which are not on Effect yet and refuse with a
// DocketError.
import { Context, Effect, Layer } from 'effect';
import { DocketError, type Ctx } from '@/entry/docket/ctx.ts';
import { Outside } from '@/entry/docket/outside.ts';
import { report, retrying, unreached, type RunCall } from '@/features/runs/index.ts';
import { AgentCallRefused } from './errors.ts';

export class AgentLinkRunsService extends Context.Service<
  AgentLinkRunsService,
  {
    readonly report: (agent: string, input: Parameters<typeof report>[2]) => Effect.Effect<void, AgentCallRefused>;
    // a call to an agent that gave up, shown on its run's card
    readonly unreached: (d: RunCall, why: string) => Effect.Effect<void, AgentCallRefused>;
    // a failed call tried again from the hub: its request goes back in line
    readonly retrying: (d: RunCall) => Effect.Effect<void, AgentCallRefused>;
  }
>()('agentlab/agent-link/AgentLinkRunsService', {
  make: Effect.gen(function* make() {
    const outside = yield* Outside;
    // what the runs' rules do, a refusal as the status it carries
    const asked = (use: (ctx: Ctx) => void | Promise<void>) =>
      Effect.flatMap(
        outside.sync((ctx) => ctx),
        (ctx) =>
          Effect.tryPromise({
            try: async () => {
              await use(ctx);
            },
            catch: (error) => error,
          }).pipe(
            Effect.catch((error) =>
              error instanceof DocketError
                ? Effect.fail(new AgentCallRefused({ message: error.message, status: error.status }))
                : Effect.die(error),
            ),
          ),
      );
    return {
      report: (agent, input) => asked((ctx) => report(ctx, agent, input)),
      unreached: (d, why) => asked((ctx) => unreached(ctx, d, why)),
      retrying: (d) =>
        asked((ctx) => {
          retrying(ctx, d);
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
