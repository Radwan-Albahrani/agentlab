// The features' services over the service's base, and the Ctx the rest of the service works with.
import { Effect, Layer } from 'effect';
import type { Ctx } from '../entry/docket/ctx.ts';
import { Docket, type DocketBase } from '../entry/docket/base.ts';
import { CompanionViewService } from '../features/companions/index.ts';
import { MentionsRepository } from '../features/mentions/docket/index.ts';
import { People } from '../features/people/index.ts';
import { Runs } from '../features/runs/docket/index.ts';

export const featuresOf = (base: DocketBase) =>
  Layer.mergeAll(People.layer, CompanionViewService.layer, Runs.layer, MentionsRepository.layer).pipe(
    Layer.provideMerge(Layer.succeed(Docket, base)),
  );

export const contextOf: Effect.Effect<Ctx, never, Docket | People | CompanionViewService | Runs | MentionsRepository> =
  Effect.gen(function* context() {
    const base = yield* Docket;
    return {
      ...base,
      people: yield* People,
      companions: yield* CompanionViewService,
      runs: yield* Runs,
      mentions: yield* MentionsRepository,
    };
  });
