// How a route answers: a feature's operation as one wide event with its refusals told to the person, a refusal's own
// class, and a T3 failure as its caller hears it.
import type { CallError } from '@agentlab/core';
import { refuse } from '@agentlab/platform/rpc/fastify';
import { Effect } from 'effect';
import { withLogger, type EvlogLogger } from 'evlog/effect';

// What the person did can't be done, and why, in words for them (the hub answers 400 with it).
export class Refusal extends Error {
  override readonly name = 'Refusal';
}

interface Refused {
  readonly message: string;
}

interface Tagged extends Refused {
  readonly _tag: string;
}

// A T3 failure by what a caller tells apart: @agentlab/t3's T3Unreachable and T3Refused (only accounts reaches T3).
interface T3Failure {
  readonly _tag: string;
  readonly why: string;
}

// Runs `work` as the wide event `action`: its value, or the failure it ended with.
async function ran<A, E>(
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
  const out = await ran(action, work);
  if (out.ok) return out.value;
  throw new Refusal(out.e.message);
}

// Docket's: a refusal answers with its status (`statuses`, by tag).
export async function answeredWith<A, E extends Tagged>(
  action: string,
  work: Effect.Effect<A, E, EvlogLogger>,
  statuses: Readonly<Record<E['_tag'], number>>,
): Promise<A> {
  const out = await ran(action, work);
  if (out.ok) return out.value;
  throw refuse(statuses[out.e._tag as E['_tag']], out.e.message);
}

// T3 refused (409), timed out (504) or could not be reached (502), in T3's words.
export function answerOf(error: T3Failure): CallError {
  if (error.why.endsWith('t3 timed out')) return refuse(504, 't3 timed out');
  return refuse(error._tag === 'T3Refused' ? 409 : 502, error.why.slice(0, 400));
}
