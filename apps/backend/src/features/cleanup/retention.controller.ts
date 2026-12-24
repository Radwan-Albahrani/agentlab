// The Accounts app's route for old chats' retention, the owner's key: the host's cleanup calls it.
import { runtime } from '@agentlab/core/runtime';
import { serve } from '@agentlab/platform/rpc/fastify';
import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance } from 'fastify';
import { Runner } from '@/core/runner.ts';
import { answerOf } from '@/features/chats/index.ts';
import { CleanupRetentionService } from './retention.service.ts';

export class CleanupRetentionController extends Context.Service<
  CleanupRetentionController,
  { readonly routes: (app: FastifyInstance) => void }
>()('agentlab/cleanup/CleanupRetentionController', {
  make: Effect.gen(function* cleanupRetentionController() {
    const retention = yield* CleanupRetentionService;
    const run = (yield* Runner).promise;
    return {
      routes: (app) => {
        serve(app, runtime.retention, (input) => run(Effect.mapError(retention.run(input), answerOf)));
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(CleanupRetentionService.layer));
}
