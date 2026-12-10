// What the agent hands over, as items to check: the one place an outbox folder is read. Checking and acting on an item is
// utils/outbox.ts, recording it the ledger's (the tasks feature).
import { Context, Effect, Layer } from 'effect';
import { join } from 'node:path';
import { serve } from '@/utils/companion-runtime.ts';
import { OutboxRepository } from './repository.ts';

export class OutboxService extends Context.Service<
  OutboxService,
  {
    readonly box: (outbox: string) => string;
    // the items of the folder's send.json (one item or a list), taken once
    readonly items: (box: string) => Effect.Effect<unknown[]>;
    // the items not taken yet go back for the next pass
    readonly putBack: (box: string, items: readonly unknown[]) => Effect.Effect<void>;
    // a PR review's hand-over (review.json), taken once; null when there is none
    readonly review: (box: string) => Effect.Effect<unknown>;
  }
>()('agentlab/outbox/OutboxService', {
  make: Effect.gen(function* make() {
    const repo = yield* OutboxRepository;
    return {
      box: repo.box,
      items: (box) =>
        Effect.map(repo.take(box, 'send.json'), (taken) =>
          taken === null ? [] : Array.isArray(taken) ? taken.map((one: unknown) => one) : [taken],
        ),
      putBack: repo.putBack,
      review: (box) => repo.take(box, 'review.json'),
    };
  }),
}) {
  static readonly layer = Layer.effect(OutboxService, OutboxService.make);
}

serve((opts) => OutboxService.layer.pipe(Layer.provide(OutboxRepository.layer(join(opts.files, 'outbox')))));
