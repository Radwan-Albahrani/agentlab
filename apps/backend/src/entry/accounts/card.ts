// The agent's card gets what it says of the sign-ins and the code index from those features, so the agents feature, which
// the hub reads too, imports none of the code that talks to T3.
import { Effect, Layer } from 'effect';
import { AgentsCardService } from '@/features/agents/index.ts';
import { CodeIndexService } from '@/features/code-index/index.ts';
import { cardOf, SignInsService } from '@/features/sign-ins/index.ts';
import { AgentCtx } from './ctx.ts';

export const AgentCardLive = Layer.effect(
  AgentsCardService,
  Effect.gen(function* make() {
    const ctx = yield* AgentCtx;
    const { signIns } = yield* SignInsService;
    const index = yield* CodeIndexService;
    return AgentsCardService.make(
      Effect.gen(function* read() {
        const card = yield* Effect.promise(() => cardOf(ctx, signIns));
        return { ...card, codeIndex: yield* index.health };
      }),
    );
  }),
);
