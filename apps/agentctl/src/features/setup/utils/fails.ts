// What a command of the setup feature fails with: a failure to show, or a command that ran too long.
import { Effect } from 'effect';
import type { Failed, TimeoutExpired } from '@/core/errors.ts';

export type Fails = Failed | TimeoutExpired;

// A call into code that is not on Effect yet: what it throws stays the error the caller catches.
export const calling = <A>(call: () => A | Promise<A>): Effect.Effect<A, Fails> =>
  Effect.tryPromise({ try: async () => call(), catch: (error) => error as Fails });
