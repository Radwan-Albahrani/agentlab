// The hand-overs of the runs: a pull request handed to the owner's companion for a run that is over since is withdrawn
// (an earlier version left it when its run stopped), so its companion stops the review instead of going on with it.
import { Context, Effect, Layer } from 'effect';
import { ReviewsService } from './service.ts';

// Whether a run is over; the runs feature provides it, so reviews never reach into the runs.
export class RunStages extends Context.Service<
  RunStages,
  { readonly over: (runId: string) => Effect.Effect<boolean> }
>()('agentlab/reviews/RunStages') {}

export class RunReviews extends Context.Service<
  RunReviews,
  { readonly withdrawStranded: (nowS: number) => Effect.Effect<void> }
>()('agentlab/reviews/RunReviews', {
  make: Effect.gen(function* make() {
    const stages = yield* RunStages;
    const reviews = yield* ReviewsService;
    return {
      withdrawStranded: (nowS) =>
        Effect.gen(function* withdrawStranded() {
          for (const h of yield* reviews.openAll()) {
            if (yield* stages.over(h.runId)) yield* reviews.withdraw(h, nowS);
          }
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(ReviewsService.layer));
}
