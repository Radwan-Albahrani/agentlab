// The Accounts app's routes for the chat cleanups, the owner's key: the switches (the hub saves them, the host's cleanup
// asks them) and old chats' retention.
import { accounts } from '@agentlab/core/accounts';
import { runtime } from '@agentlab/core/runtime';
import { serve } from '@agentlab/platform/rpc/fastify';
import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance } from 'fastify';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { Runner } from '@/core/runner.ts';
import { readChatCleanup, writeChatCleanup } from '@/features/agent-settings/index.ts';
import { answerOf } from '@/features/chats/index.ts';
import { CleanupRetentionService } from './retention.service.ts';

export class CleanupRetentionController extends Context.Service<
  CleanupRetentionController,
  { readonly routes: (app: FastifyInstance) => void }
>()('agentlab/cleanup/CleanupRetentionController', {
  make: Effect.gen(function* cleanupRetentionController() {
    const retention = yield* CleanupRetentionService;
    const ctx = yield* AgentCtx;
    const run = (yield* Runner).promise;
    const switches = () => Promise.resolve(readChatCleanup(ctx.paths.settings));
    return {
      routes: (app) => {
        serve(app, accounts.chatCleanup, switches);
        serve(app, accounts.saveChatCleanup, (input) => {
          writeChatCleanup(ctx.paths.settings, input);
          return switches();
        });
        serve(app, runtime.chatCleanup, switches);
        serve(app, runtime.retention, (input) => run(Effect.mapError(retention.run(input), answerOf)));
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(CleanupRetentionService.layer));
}
