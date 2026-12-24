// The watch's routes: the owner's (the hub and the agent's `watch` command, with the Accounts key) and a companion's (the
// bridge, its own key). A companion starts watches as itself, relays only the owner's button presses (merge, undo,
// decline, confirm, stop) and takes the notices of the watches it was called for. A confirm, merge or undo needs the
// owner's signed approval (utils/approval.ts, checked in utils/engine.ts act) on either route: the agent's own chats share
// its key, so a key proves nothing.
import { BUTTON_ACTIONS, watchBridge, watchOwner } from '@agentlab/core/watch';
import { refuse, serve } from '@agentlab/platform/rpc/fastify';
import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Runner } from '@/core/runner.ts';
import { WatchesService } from './service.ts';

export class WatchesController extends Context.Service<
  WatchesController,
  {
    readonly owner: (app: FastifyInstance) => void;
    // `caller` is the companion whose bridge key the request carries
    readonly bridge: (scope: FastifyInstance, caller: (req: FastifyRequest) => string) => void;
    // whether a T3 chat is the own chat of one of `companion`'s watches: it may write there
    readonly chatIsOf: (thread: string, companion: string) => Effect.Effect<boolean>;
  }
>()('agentlab/watches/WatchesController', {
  make: Effect.gen(function* make() {
    const watches = yield* WatchesService;
    const run = (yield* Runner).promise;
    return {
      owner: (app) => {
        serve(app, watchOwner.list, () => run(watches.list));
        serve(app, watchOwner.needs, () => run(watches.needs));
        serve(app, watchOwner.notices, () => run(Effect.map(watches.unsent, (items) => ({ items }))));
        serve(app, watchOwner.taken, (input) => run(Effect.as(watches.sent(input.ids), { ok: true as const })));
        serve(app, watchOwner.start, (input) =>
          run(watches.start({ ...input, by: input.by || 'the owner on the hub' })),
        );
        serve(app, watchOwner.startMany, (input) =>
          run(watches.startMany({ ...input, by: input.by || 'the owner on the hub' })),
        );
        serve(app, watchOwner.act, (input) => run(Effect.map(watches.act(input), (message) => ({ message }))));
      },
      chatIsOf: watches.chatIsOf,
      bridge: (scope, caller) => {
        serve(scope, watchBridge.chat, (input, req) =>
          run(
            Effect.flatMap(watches.chatFor(input.id, input.hit, caller(req)), (chat) =>
              chat ? Effect.succeed(chat) : Effect.fail(refuse(403, 'not a watch of this companion')),
            ),
          ),
        );
        serve(scope, watchBridge.start, (input, req) => {
          if (input.called && input.called.companion !== caller(req))
            throw refuse(403, 'a companion starts watches as itself');
          return run(watches.start({ ...input, by: input.by || 'the owner' }));
        });
        serve(scope, watchBridge.startMany, (input, req) => {
          if (input.called && input.called.companion !== caller(req))
            throw refuse(403, 'a companion starts watches as itself');
          return run(watches.startMany({ ...input, by: input.by || 'the owner' }));
        });
        serve(scope, watchBridge.notices, (_input, req) =>
          run(Effect.map(watches.noticesFor(caller(req)), (items) => ({ items }))),
        );
        serve(scope, watchBridge.taken, (input, req) =>
          run(
            Effect.flatMap(watches.taken(input.id, caller(req)), (took) =>
              took ? Effect.succeed({ ok: true as const }) : Effect.fail(refuse(403, 'not a notice of this companion')),
            ),
          ),
        );
        serve(scope, watchBridge.act, (input, req) => {
          if (!(BUTTON_ACTIONS as readonly string[]).includes(input.action))
            throw refuse(403, 'a companion relays buttons only');
          return run(
            Effect.gen(function* act() {
              const w = yield* watches.companionOf(input.id);
              if (!w || w.over) return yield* Effect.fail(refuse(409, 'That watch is over.'));
              if (w.companion !== caller(req)) return yield* Effect.fail(refuse(403, 'not a watch of this companion'));
              return { message: yield* watches.act(input) };
            }),
          );
        });
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(WatchesService.layer));
}
