// The routes of the `review-pr` command, for the owner's key alone.
import { chatReviewOwner } from '@agentlab/core/chat-review';
import { refuse, serve } from '@agentlab/platform/rpc/fastify';
import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance } from 'fastify';
import { Runner } from '@/core/runner.ts';
import { ReviewsChatService } from './chat.service.ts';

export class ReviewsChatController extends Context.Service<
  ReviewsChatController,
  // `app` is a scope that admits the owner's key alone
  { readonly routes: (app: FastifyInstance) => void }
>()('agentlab/reviews/ReviewsChatController', {
  make: Effect.gen(function* make() {
    const reviews = yield* ReviewsChatService;
    const run = (yield* Runner).promise;
    // what went wrong is for the person to read
    const said = (work: ReturnType<typeof reviews.brief>) =>
      run(
        work.pipe(
          Effect.mapError((error) => refuse(409, error.message)),
          Effect.map((text) => ({ text })),
        ),
      );
    return {
      routes: (app) => {
        serve(app, chatReviewOwner.brief, ({ pr, cwd }) => said(reviews.brief(pr, cwd)));
        serve(app, chatReviewOwner.post, ({ pr, head }) => said(reviews.post(pr, head)));
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(ReviewsChatService.layer));
}
