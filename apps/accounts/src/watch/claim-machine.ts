// One claim of a PR as a machine: proposed (the exploration wrote it down) -> watching (released: its monitors' readings
// add up here) -> confirmed / not_confirmed / failing; not_observable when nothing connected can show it. A feature
// confirmed by its first uses can still fail on a later error. A claim not confirmed or failing wakes the model: its
// report is kept here. Pure; the claim's row keeps the snapshot, and claims.ts decides from it.
import type { ClaimState } from '@agentlab/contracts/watch';
import { assign, initialTransition, setup, transition, type SnapshotFrom } from 'xstate';
import type { Role } from './spec.ts';

export { CLAIM_STATES, type ClaimState } from '@agentlab/contracts/watch';

export interface ClaimContext {
  before: number | null; // the usual before release: a value (performance), per hour (fix); null when none was read
  sum: number; // measure: the values weighted by samples (a value), or the events (a count)
  weight: number; // measure: the samples (or ticks) behind `sum`, for a value
  samples: number; // the events behind the measure, or a feature's uses
  minutes: number; // how long its readings cover
  uses: number;
  errors: Record<string, number>; // a feature's failures on its path, per error
  link: string;
  detail: string; // why it is in its state, in words
  report: string; // the model's look into it
}

export type ClaimEvent =
  | { type: 'arm'; before: number | null } // released: the usual before it, from the baseline
  | { type: 'unobservable'; why: string }
  | {
      type: 'read';
      role: Role;
      op: 'count' | 'sum' | 'value';
      groups: Record<string, number>;
      samples: number;
      minutes: number;
      link: string;
    }
  | { type: 'confirm'; detail: string }
  | { type: 'fail'; detail: string }
  | { type: 'unconfirmed'; detail: string }
  | { type: 'report'; text: string };

const total = (groups: Record<string, number>) => Object.values(groups).reduce((a, b) => a + b, 0);

export const claimMachine = setup({
  types: { context: {} as ClaimContext, events: {} as ClaimEvent },
  actions: {
    arm: assign(({ event }) => (event.type === 'arm' ? { before: event.before } : {})),
    detail: assign(({ event }) =>
      'detail' in event
        ? { detail: event.detail.slice(0, 300) }
        : 'why' in event
          ? { detail: event.why.slice(0, 300) }
          : {},
    ),
    report: assign(({ event }) => (event.type === 'report' ? { report: event.text.slice(0, 2000) } : {})),
    read: assign(({ context, event }) => {
      if (event.type !== 'read') return {};
      const link = event.link || context.link;
      if (event.role === 'errors') {
        const errors = { ...context.errors };
        for (const [g, n] of Object.entries(event.groups)) if (n > 0) errors[g] = (errors[g] ?? 0) + n;
        return { errors, link };
      }
      if (event.role === 'uses') {
        const uses = total(event.groups);
        return {
          uses: context.uses + uses,
          samples: context.samples + uses,
          minutes: context.minutes + event.minutes,
          link,
        };
      }
      if (event.op === 'value') {
        const value = Math.max(0, ...Object.values(event.groups));
        const w = event.samples || 1;
        return {
          sum: context.sum + value * w,
          weight: context.weight + w,
          samples: context.samples + event.samples,
          minutes: context.minutes + event.minutes,
          link,
        };
      }
      const events = total(event.groups);
      return {
        sum: context.sum + events,
        samples: context.samples + events,
        minutes: context.minutes + event.minutes,
        link,
      };
    }),
  },
}).createMachine({
  id: 'claim',
  initial: 'proposed',
  context: {
    before: null,
    sum: 0,
    weight: 0,
    samples: 0,
    minutes: 0,
    uses: 0,
    errors: {},
    link: '',
    detail: '',
    report: '',
  },
  states: {
    proposed: {
      on: {
        arm: { target: 'watching', actions: 'arm' },
        unobservable: { target: 'not_observable', actions: 'detail' },
      },
    },
    watching: {
      on: {
        read: { actions: 'read' },
        confirm: { target: 'confirmed', actions: 'detail' },
        fail: { target: 'failing', actions: 'detail' },
        unconfirmed: { target: 'not_confirmed', actions: 'detail' },
        unobservable: { target: 'not_observable', actions: 'detail' },
      },
    },
    confirmed: { on: { read: { actions: 'read' }, fail: { target: 'failing', actions: 'detail' } } },
    not_confirmed: { on: { report: { actions: 'report' } } },
    failing: { on: { read: { actions: 'read' }, report: { actions: 'report' } } },
    not_observable: {},
  },
});

export type ClaimSnapshot = SnapshotFrom<typeof claimMachine>;

export function freshClaim(): ClaimSnapshot {
  return initialTransition(claimMachine)[0];
}

export function restoreClaim(state: ClaimState, context: ClaimContext): ClaimSnapshot {
  return claimMachine.resolveState({ value: state, context });
}

// The next snapshot; an event its state does not take is a bug, so it throws.
export function moveClaim(snapshot: ClaimSnapshot, event: ClaimEvent): ClaimSnapshot {
  if (!snapshot.can(event)) throw new Error(`a claim ${snapshot.value} cannot take ${event.type}`);
  return transition(claimMachine, snapshot, event)[0];
}

// Settled for the verdict: it will not change on its own any more.
export function claimSettled(state: ClaimState): boolean {
  return state !== 'proposed' && state !== 'watching';
}
