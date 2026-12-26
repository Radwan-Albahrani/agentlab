// Shared builds as Docket serves them over the link: the agent is whoever the service dialled.
import type { buildCalls } from '@agentlab/core/builds';
import { CallError } from '@agentlab/core';
import type { Handlers } from '@agentlab/platform/rpc/link';
import { Context, Effect, Layer } from 'effect';
import { Runner } from '@/core/runner.ts';
import type { BuildsRefused } from './errors.ts';
import { BuildsService } from './service.ts';

export class BuildsDocketController extends Context.Service<
  BuildsDocketController,
  { readonly handlers: (agent: string) => Handlers<typeof buildCalls> }
>()('agentlab/builds/BuildsDocketController', {
  make: Effect.gen(function* make() {
    const builds = yield* BuildsService;
    const run = yield* Runner;
    const refusing = <A>(work: Effect.Effect<A, BuildsRefused>): Promise<A> =>
      run.promise(Effect.mapError(work, (e) => new CallError(e.status, e.message, '')));
    return {
      handlers: (agent) => ({
        buildGet: (input) => refusing(builds.get(agent, input)),
        buildPut: (input) => refusing(builds.put(agent, input)),
        buildRelease: (input) => refusing(builds.release(agent, input)),
        buildDrop: (input) => refusing(builds.drop(agent, input)),
        buildList: () => refusing(builds.list(agent)),
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
