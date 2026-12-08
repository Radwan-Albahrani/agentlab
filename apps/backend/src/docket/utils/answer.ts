// A feature's operation behind a route: one wide event, and the refusals it fails with answered with their statuses.
import { refuse } from '@agentlab/platform/rpc/fastify';
import { Effect } from 'effect';
import { withLogger, type EvlogLogger } from 'evlog/effect';

interface Refusal {
  readonly _tag: string;
  readonly message: string;
}

// Runs `work` as the wide event `action`; a refusal answers with its status (`statuses`, by tag).
export async function answered<A, E extends Refusal>(
  action: string,
  work: Effect.Effect<A, E, EvlogLogger>,
  statuses: Readonly<Record<E['_tag'], number>>,
): Promise<A> {
  const out = await Effect.runPromise(
    work.pipe(
      withLogger(action),
      Effect.match({
        onFailure: (e: E) => ({ ok: false as const, e }),
        onSuccess: (value: A) => ({ ok: true as const, value }),
      }),
    ),
  );
  if (out.ok) return out.value;
  throw refuse(statuses[out.e._tag as E['_tag']], out.e.message);
}
