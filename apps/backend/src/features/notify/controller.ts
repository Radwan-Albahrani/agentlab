// The routes of the `notify` command and of the hub's ping poll, for the owner's key alone.
import { notifyHub, notifyOwner } from '@agentlab/core/notify';
import { refuse, serve } from '@agentlab/platform/rpc/fastify';
import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance } from 'fastify';
import { Runner } from '@/core/runner.ts';
import { NotifyService } from './service.ts';

export class NotifyController extends Context.Service<
  NotifyController,
  // `app` is a scope that admits the owner's key alone
  { readonly routes: (app: FastifyInstance) => void }
>()('agentlab/notify/NotifyController', {
  make: Effect.gen(function* make() {
    const notes = yield* NotifyService;
    const run = (yield* Runner).promise;
    return {
      routes: (app) => {
        serve(app, notifyOwner.send, (input) =>
          run(
            notes.send(input).pipe(
              Effect.mapError((error) => refuse(error._tag === 'TooManyNotes' ? 429 : 400, error.message)),
              Effect.map((id) => ({ id })),
            ),
          ),
        );
        serve(app, notifyOwner.outcome, ({ id }) => run(Effect.map(notes.outcome(id), (outcome) => ({ outcome }))));
        serve(app, notifyHub.pending, () => run(Effect.map(notes.pending, (found) => ({ notes: found }))));
        serve(app, notifyHub.taken, ({ id, outcome }) =>
          run(Effect.as(notes.taken(id, outcome), { ok: true as const })),
        );
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(NotifyService.layer));
}
