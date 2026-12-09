// The hub's env variables of the agent (the owner's routes: the app checks who calls before these).
import type { FastifyInstance } from 'fastify';
import { Context, Effect, Layer } from 'effect';
import { accounts } from '@agentlab/core/accounts';
import { refuse, serve } from '@agentlab/platform/rpc/fastify';
import type { Applied } from './utils/envfile.ts';
import { SettingsService } from './service.ts';

const counted = (done: Applied) => ({ errors: done.errors, count: done.count });

export class SettingsController extends Context.Service<
  SettingsController,
  { readonly routes: (app: FastifyInstance) => void }
>()('agentlab/agent-settings/SettingsController', {
  make: Effect.gen(function* make() {
    const settings = yield* SettingsService;
    return {
      routes: (app) => {
        serve(app, accounts.envValue, async (input) => ({
          key: input.k,
          value: await Effect.runPromise(settings.value(input.k)),
        }));
        serve(app, accounts.envSet, async (input) => {
          const done = await Effect.runPromise(settings.set(input.key, input.value));
          if (!done.ok) throw refuse(400, done.errors.join(' '));
          return counted(done);
        });
        serve(app, accounts.envDelete, async (input) => counted(await Effect.runPromise(settings.remove(input.key))));
        serve(app, accounts.envImport, async (input) =>
          counted(await Effect.runPromise(settings.importText(input.text))),
        );
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(SettingsService.layer));
}
