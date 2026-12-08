// The hand-overs of the runs: a pull request handed to the owner's companion for a run that is over since is withdrawn
// (an earlier version left it when its run stopped), so its companion stops the review instead of going on with it.
import { Context, Effect, Layer } from 'effect';
import type { Stage } from '@agentlab/core/docket-model';
import { ReviewsService } from '../reviews/index.ts';
import { RunsRepository } from './repository.ts';
import { isOver } from './utils/pipeline.ts';

export class RunReviews extends Context.Service<
  RunReviews,
  { readonly withdrawStranded: (nowS: number) => Effect.Effect<void> }
>()('agentlab/runs/RunReviews', {
  make: Effect.gen(function* make() {
    const repo = yield* RunsRepository;
    const reviews = yield* ReviewsService;
    return {
      withdrawStranded: (nowS) =>
        Effect.gen(function* withdrawStranded() {
          const stages = new Map((yield* repo.stages()).map((r) => [r.runId, r.stage]));
          for (const h of yield* reviews.openAll()) {
            const stage = stages.get(h.runId);
            if (stage !== undefined && isOver(stage as Stage)) yield* reviews.withdraw(h, nowS);
          }
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(RunsRepository.layer, ReviewsService.layer)),
  );
}
