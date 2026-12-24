// The repos queue's job, and putting unfinished adds back on it when the app starts.
import { handle, type Handler } from '@agentlab/platform/queue';
import { Context, Effect, Layer } from 'effect';
import { Runner } from '@/core/runner.ts';
import { ReposService } from './service.ts';
import { addRepo } from './utils/defs.ts';

export class ReposJobs extends Context.Service<
  ReposJobs,
  { readonly handlers: readonly Handler[]; readonly resume: Effect.Effect<void> }
>()('agentlab/repos/ReposJobs', {
  make: Effect.gen(function* make() {
    const repos = yield* ReposService;
    const run = (yield* Runner).promise;
    return {
      handlers: [handle(addRepo, (data) => run(repos.run(data.repo)))],
      resume: repos.resume,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
