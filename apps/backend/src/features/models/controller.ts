// The hub's view of the model tiers and settings (the owner's routes: the app checks who calls before these).
import type { FastifyInstance } from 'fastify';
import { Context, Effect, Layer } from 'effect';
import { accounts } from '@agentlab/core/accounts';
import { serve } from '@agentlab/platform/rpc/fastify';
import { ModelsService } from './service.ts';

export class ModelsController extends Context.Service<
  ModelsController,
  { readonly routes: (app: FastifyInstance) => void }
>()('agentlab/models/ModelsController', {
  make: Effect.gen(function* make() {
    const models = yield* ModelsService;
    return {
      routes: (app) => {
        serve(app, accounts.models, () => Effect.runPromise(models.view));
        serve(app, accounts.saveModels, (input) => Effect.runPromise(models.save(input)));
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
