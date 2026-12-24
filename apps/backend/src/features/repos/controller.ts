// The first day's routes on the agent (the owner's: the app checks who calls before these).
import type { FastifyInstance } from 'fastify';
import { Context, Effect, Layer } from 'effect';
import { accounts } from '@agentlab/core/accounts';
import { serve } from '@agentlab/platform/rpc/fastify';
import { Runner } from '@/core/runner.ts';
import { ReposService } from './service.ts';

export class ReposController extends Context.Service<
  ReposController,
  { readonly routes: (app: FastifyInstance) => void }
>()('agentlab/repos/ReposController', {
  make: Effect.gen(function* make() {
    const run = (yield* Runner).promise;
    const repos = yield* ReposService;
    return {
      routes: (app) => {
        serve(app, accounts.firstDay, () => run(repos.firstDay));
        serve(app, accounts.repos, () => run(repos.list));
        serve(app, accounts.addRepos, (input) => run(Effect.map(repos.add(input.repos), (message) => ({ message }))));
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
