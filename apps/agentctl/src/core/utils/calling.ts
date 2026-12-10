// Calls into code that is not on Effect yet, as Effects.
import { Effect } from 'effect';
import { Failed, TimeoutExpired } from '@/core/errors.ts';

// What a command or a check fails with: a failure to show, or a command that ran too long.
export type Fails = Failed | TimeoutExpired;

// What the call returns (or resolves to) is the Effect's value, what it throws is its failure as it was thrown.
export const legacy = <A>(call: () => A | Promise<A>): Effect.Effect<A, unknown> =>
  Effect.tryPromise({ try: async () => call(), catch: (error) => error });

// What was thrown that is a failure to show (Failed, TimeoutExpired) stays one; anything else is a defect.
export const refail = (error: unknown): Effect.Effect<never, Fails> =>
  error instanceof Failed || error instanceof TimeoutExpired ? Effect.fail(error) : Effect.die(error);

export const calling = <A>(call: () => A | Promise<A>): Effect.Effect<A, Fails> =>
  legacy(call).pipe(Effect.catch(refail));

// A synchronous call: it runs where the Effect runs (so a plain facade can run it with edge.sync).
export const attempt = <A>(call: () => A): Effect.Effect<A, Fails> =>
  Effect.try({ try: call, catch: (error) => error }).pipe(Effect.catch(refail));

// The call's value, or `fallback` when it throws anything: `try { return call() } catch { return fallback }`.
export const swallowing = <A, B>(call: () => A | Promise<A>, fallback: B): Effect.Effect<A | B> =>
  legacy(call).pipe(Effect.catch(() => Effect.succeed(fallback)));

// A call whose throw is a crash, as it was (rethrown at the edge).
export const crashing = <A>(call: () => A | Promise<A>): Effect.Effect<A> => Effect.orDie(legacy(call));

// Work out something that fails with a Failed or a Needs: that is its failure, any other error a crash.
export const worked = <A>(work: () => A): Effect.Effect<A, Failed> =>
  Effect.try({ try: work, catch: (error) => error }).pipe(
    Effect.catch((error) => (error instanceof Failed ? Effect.fail(error) : Effect.die(error))),
  );
