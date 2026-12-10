// The open pull requests the companion can review, for the hub to list: replaced on each re-read. How they are read from
// GitHub and joined with their reviews is utils/pulls.ts and utils/list.ts; this is where the list is stored.
import type { PullRow } from '@agentlab/platform/companion';
import { Context, Effect, Layer } from 'effect';
import { serve } from '@/utils/companion-runtime.ts';
import { PullsRepository } from './pulls.repository.ts';

export class PullsService extends Context.Service<
  PullsService,
  {
    // the list now: these, every other one gone
    readonly replace: (rows: readonly PullRow[]) => Effect.Effect<void>;
  }
>()('agentlab/reviews/PullsService', {
  make: Effect.gen(function* make() {
    const repo = yield* PullsRepository;
    return { replace: repo.replace };
  }),
}) {
  static readonly layer = Layer.effect(PullsService, PullsService.make);
}

serve(() => PullsService.layer.pipe(Layer.provide(PullsRepository.layer)));
