// The `review-pr` command of a T3 chat: a review's brief and how to start it, and the finished review posted.
import { errorText } from '@agentlab/platform/utils/text';
import { Context, Effect, Layer } from 'effect';
import { ReviewAskFailed } from './errors.ts';
import { ReviewsOwnerClient, type ReviewCalls } from './owner.client.ts';
import { reviewOf } from './utils/command.ts';

export class ReviewsCli extends Context.Service<
  ReviewsCli,
  {
    // the command's run: 0 or 1, what went wrong on stderr (`api`: the owner client's calls by default)
    readonly run: (
      args: string[],
      cwd: string,
      out: (t: string) => void,
      err: (t: string) => void,
      api?: ReviewCalls,
    ) => Effect.Effect<number>;
  }
>()('agentlab/reviews/ReviewsCli', {
  make: Effect.gen(function* make() {
    const owner = yield* ReviewsOwnerClient;
    return {
      run: (args, cwd, out, err, api) =>
        Effect.gen(function* command() {
          const calls = api ?? (yield* owner.calls());
          return yield* Effect.tryPromise({
            try: () => reviewOf(calls, args, cwd),
            catch: (error) => new ReviewAskFailed({ message: errorText(error) }),
          });
        }).pipe(
          Effect.match({
            onSuccess: (text) => {
              out(`${text}\n`);
              return 0;
            },
            onFailure: (error) => {
              err(`review-pr: ${error.message}\n`);
              return 1;
            },
          }),
        ),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(ReviewsOwnerClient.layer));
}
