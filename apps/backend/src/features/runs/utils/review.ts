// The agent's own review of a pull request, sized on the review ladder: the same brief a companion's review follows.
import { Effect } from 'effect';
import { modelsOf, type Models } from '@agentlab/platform/review/brief';
import type { Plan } from '@agentlab/platform/review/triage';
import { reviewBrief, sizeReview } from '@/features/reviews/index.ts';
import { Deps, T3 } from './services.ts';

export interface ReviewedPr {
  repo: string;
  number: number;
  url: string;
}

// The models it runs on, and the PR's plan on the ladder (null: no PR, or it can't be sized).
export function sized(pr: ReviewedPr | null): Effect.Effect<{ plan: Plan | null; models: Models }, never, Deps | T3> {
  return Effect.gen(function* sized() {
    const d = yield* Deps;
    const resolved = yield* (yield* T3).tiers;
    const models = modelsOf(resolved);
    if (!pr || !resolved?.tiers) return { plan: null, models };
    const reviews = d.modelSettings().uses.reviews;
    const plan = yield* Effect.tryPromise(() => sizeReview((args) => d.gh(args), d.rung, pr, reviews)).pipe(
      Effect.orElseSucceed(() => null),
    );
    return { plan, models };
  });
}

// The brief of a review of a PR no run made, handed over as `box`/review.json.
export function reviewOf(
  pr: ReviewedPr,
  issue: { identifier: string; title: string },
  box: string,
): Effect.Effect<string, never, Deps | T3> {
  return Effect.map(sized(pr), ({ plan, models }) => reviewBrief({ pr, issue, kind: 'the task', box, plan, models }));
}
