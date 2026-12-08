// A feature's operation behind a route: one wide event, and what it refuses answered as the person's own refusal (400).
import { Effect } from 'effect';
import { withLogger, type EvlogLogger } from 'evlog/effect';
import { Refusal } from '../store/files.ts';

interface Refused {
  readonly message: string;
}

// Runs `work` as the wide event `action`; a refusal it fails with reaches the person in words.
export async function answered<A, E extends Refused>(
  action: string,
  work: Effect.Effect<A, E, EvlogLogger>,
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
  throw new Refusal(out.e.message);
}
