// A call into code that is not on Effect yet: what it returns (or resolves to) is the Effect's value, what it throws is
// its failure as it was thrown, so the caller can still catch the error classes that code throws.
import { Effect } from 'effect';

export const legacy = <A>(call: () => A | Promise<A>): Effect.Effect<A, unknown> =>
  Effect.tryPromise({ try: async () => call(), catch: (error) => error });
