// A review asked for in a T3 chat (utils/asked.ts), on what the Accounts app has: the agent's `gh` sign-in, its models
// and T3.
import { askRung } from '@agentlab/platform/review/triage';
import { errorText } from '@agentlab/platform/utils/text';
import { Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { Runner } from '@/core/runner.ts';
import { ChatsTriageService } from '@/features/chats/index.ts';
import { GithubGhClient } from '@/features/github/index.ts';
import { ReviewsBoxService } from './box.service.ts';
import { ReviewAskFailed } from './errors.ts';
import { brief, post, type AskedDeps } from './utils/asked.ts';

const GIT_TIMEOUT_MS = 30_000;

export class ReviewsChatService extends Context.Service<
  ReviewsChatService,
  {
    // the review's brief written, and what the command prints: how to start it
    readonly brief: (pr: string, cwd: string) => Effect.Effect<string, ReviewAskFailed>;
    // the finished review of `head` posted as the person
    readonly post: (pr: string, head: string) => Effect.Effect<string, ReviewAskFailed>;
  }
>()('agentlab/reviews/ReviewsChatService', {
  make: Effect.gen(function* make() {
    const ctx = yield* AgentCtx;
    const gh = yield* GithubGhClient;
    const triage = yield* ChatsTriageService;
    const box = (yield* ReviewsBoxService).plain;
    const run = (yield* Runner).promise;
    const deps: AskedDeps = {
      workspace: ctx.env.workspace,
      gh: gh.promise,
      git: (args) => ctx.sh.exec(['git', ...args], { timeoutMs: GIT_TIMEOUT_MS }),
      box,
      rung: (prompt, rung) => askRung((p, tier, effort) => run(triage.triage(p, tier, effort)), prompt, rung),
      tiers: () => run(ctx.t3.client().tiers),
      reviews: () => ctx.t3.modelSettings().uses.reviews,
      now: () => ctx.now(),
    };
    const tried = (work: () => Promise<string>) =>
      Effect.tryPromise({ try: work, catch: (error) => new ReviewAskFailed({ message: errorText(error) }) });
    return {
      brief: (pr, cwd) => tried(() => brief(deps, pr, cwd)),
      post: (pr, head) => tried(() => post(deps, pr, head)),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(ReviewsBoxService.layer, ChatsTriageService.layer)),
  );
}
