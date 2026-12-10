// An Effect run at the edge of plain code (a sync function, an async method): its failure or defect is thrown as the error
// itself, so what the plain code caught before it catches still.
import { Cause, Effect, Exit } from 'effect';

const rethrown = (cause: Cause.Cause<unknown>): never => {
  throw Cause.squash(cause);
};

export const edge = {
  sync: <A, E>(effect: Effect.Effect<A, E>): A => {
    const exit = Effect.runSyncExit(effect);
    return Exit.isSuccess(exit) ? exit.value : rethrown(exit.cause);
  },
  promise: async <A, E>(effect: Effect.Effect<A, E>): Promise<A> => {
    const exit = await Effect.runPromiseExit(effect);
    return Exit.isSuccess(exit) ? exit.value : rethrown(exit.cause);
  },
};
