// The features' services over the service's base, and the Ctx the rest of the service works with.
import { Effect, Layer } from 'effect';
import type { Ctx } from './ctx.ts';
import { Docket, type Base } from './docket.ts';
import { Companions } from './features/companions/index.ts';
import { MentionsRepository } from './features/mentions/index.ts';
import { People } from './features/people/index.ts';
import { Runs } from './features/runs/index.ts';

export const featuresOf = (base: Base) =>
  Layer.mergeAll(People.layer, Companions.layer, Runs.layer, MentionsRepository.layer).pipe(
    Layer.provideMerge(Layer.succeed(Docket, base)),
  );

export const contextOf: Effect.Effect<Ctx, never, Docket | People | Companions | Runs | MentionsRepository> =
  Effect.gen(function* context() {
    const base = yield* Docket;
    return {
      ...base,
      people: yield* People,
      companions: yield* Companions,
      runs: yield* Runs,
      mentions: yield* MentionsRepository,
    };
  });
