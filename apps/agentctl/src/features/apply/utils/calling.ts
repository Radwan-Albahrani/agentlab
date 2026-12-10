// Calls into code that is not on Effect yet, as Effects.
import { Effect } from 'effect';
import { Failed, TimeoutExpired } from '@/core/errors.ts';
import { legacy } from '@/core/utils/legacy.ts';

// What was thrown that is a failure to show (Failed, TimeoutExpired) stays one; anything else is a defect.
export const refail = (error: unknown): Effect.Effect<never, Failed | TimeoutExpired> =>
  error instanceof Failed || error instanceof TimeoutExpired ? Effect.fail(error) : Effect.die(error);

export const calling = <A>(call: () => A | Promise<A>): Effect.Effect<A, Failed | TimeoutExpired> =>
  legacy(call).pipe(Effect.catch(refail));

// The call's value, or `fallback` when it throws anything: `try { return call() } catch { return fallback }`.
export const swallowing = <A, B>(call: () => A | Promise<A>, fallback: B): Effect.Effect<A | B> =>
  legacy(call).pipe(Effect.catch(() => Effect.succeed(fallback)));
