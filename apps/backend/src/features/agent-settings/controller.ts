// The hub's env variables of the agent (the owner's routes: the app checks who calls before these).
import type { FastifyInstance } from 'fastify';
import { Context, Effect, Layer } from 'effect';
import { accounts } from '@agentlab/core/accounts';
import { refuse, serve } from '@agentlab/platform/rpc/fastify';
import type { Applied } from './utils/envfile.ts';
import { AgentSettingsService } from './service.ts';

const counted = (done: Applied) => ({ errors: done.errors, count: done.count });

export class AgentSettingsController extends Context.Service<
  AgentSettingsController,
  { readonly routes: (app: FastifyInstance) => void }
>()('agentlab/agent-settings/AgentSettingsController', {
  make: Effect.gen(function* make() {
    const settings = yield* AgentSettingsService;
    return {
      routes: (app) => {
        serve(app, accounts.envValue, (input) =>
          Effect.runPromise(Effect.map(settings.value(input.k), (value) => ({ key: input.k, value }))),
        );
        serve(app, accounts.envSet, (input) =>
          Effect.runPromise(
            Effect.flatMap(settings.set(input.key, input.value), (done) =>
              done.ok ? Effect.succeed(counted(done)) : Effect.fail(refuse(400, done.errors.join(' '))),
            ),
          ),
        );
        serve(app, accounts.envDelete, (input) => Effect.runPromise(Effect.map(settings.remove(input.key), counted)));
        serve(app, accounts.envImport, (input) =>
          Effect.runPromise(Effect.map(settings.importText(input.text), counted)),
        );
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(AgentSettingsService.layer));
}
