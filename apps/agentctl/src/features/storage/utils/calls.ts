// Calls into code that is not on Effect yet (the agents' folder helpers), as Effects.
import { Effect } from 'effect';
import { Failed, TimeoutExpired } from '@/core/errors.ts';
import type { StacksDeploy } from '@/features/stacks/index.ts';

// What a command or a check fails with.
export type Fails = Failed | TimeoutExpired;

// What was thrown that is a failure to show (Failed, TimeoutExpired) stays one; anything else is a defect.
export const refail = (error: unknown): Effect.Effect<never, Fails> =>
  error instanceof Failed || error instanceof TimeoutExpired ? Effect.fail(error) : Effect.die(error);

// A synchronous call into code that is not on Effect yet: it runs where the Effect runs (so the plain facade can run it
// with edge.sync); what it throws that is a failure to show stays one.
export const attempt = <A>(call: () => A): Effect.Effect<A, Fails> =>
  Effect.try({ try: call, catch: (error) => error }).pipe(Effect.catch(refail));

// What the storage services ask of the stacks' deploy service.
export type Deploy = Pick<StacksDeploy, 'agentBusy' | 'stackContainers' | 'start' | 'stop'>;
