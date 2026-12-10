// How a route answers: a feature's operation as one wide event with its refusals told to the person, and a refusal's
// own class.
import { refuse } from '@agentlab/platform/rpc/fastify';
import { Effect } from 'effect';
import { withLogger, type EvlogLogger } from 'evlog/effect';

// What the person did can't be done, and why, in words for them (the hub answers 400 with it).
export class Refusal extends Error {
  override readonly name = 'Refusal';
}

// A failure as a Refusal: one already is, anything else is told as it came.
export const refusing = (error: unknown): Refusal =>
  error instanceof Refusal
    ? error
    : new Refusal(error instanceof Error ? error.message : String(error), { cause: error });

interface Refused {
  readonly message: string;
}

interface Tagged extends Refused {
  readonly _tag: string;
}

// Runs `work` as the wide event `action`: its value, or the failure it ended with.
export async function settled<A, E>(
  action: string,
  work: Effect.Effect<A, E, EvlogLogger>,
): Promise<{ ok: true; value: A } | { ok: false; e: E }> {
  return Effect.runPromise(
    work.pipe(
      withLogger(action),
      Effect.match({
        onFailure: (e: E) => ({ ok: false as const, e }),
        onSuccess: (value: A) => ({ ok: true as const, value }),
      }),
    ),
  );
}

// The hub's: a refusal `work` fails with reaches the person in words (as a Refusal, which the hub answers with 400).
export async function answered<A, E extends Refused>(
  action: string,
  work: Effect.Effect<A, E, EvlogLogger>,
): Promise<A> {
  const out = await settled(action, work);
  if (out.ok) return out.value;
  throw new Refusal(out.e.message);
}

// Docket's: a refusal answers with its status (`statuses`, by tag).
export async function answeredWith<A, E extends Tagged>(
  action: string,
  work: Effect.Effect<A, E, EvlogLogger>,
  statuses: Readonly<Record<E['_tag'], number>>,
): Promise<A> {
  const out = await settled(action, work);
  if (out.ok) return out.value;
  throw refuse(statuses[out.e._tag as E['_tag']], out.e.message);
}
