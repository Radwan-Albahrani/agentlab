// What every check shares: how it fails, what it records, and how it reaches code that is not on Effect yet.
import type { Failed, TimeoutExpired } from '@/core/errors.ts';
import { legacy } from '@/core/utils/legacy.ts';
import type { Checks } from '@/features/stacks/index.ts';
import { Effect } from 'effect';

export type CheckError = Failed | TimeoutExpired; // where a command a check runs gives up

export type Fact = Parameters<Checks['add']>; // a check's id, ok, message, fix and severity

// A call into code that is not on Effect yet: what it throws is a crash, as it was (rethrown at the edge).
export const old = <A>(call: () => A | Promise<A>): Effect.Effect<A> => Effect.orDie(legacy(call));
