// One claim of a PR as a machine: proposed (the exploration wrote it down) -> watching (released: each check judges it)
// -> confirmed (two checks in a row saw it working) / failing (a check saw it not working) / not_confirmed (the window
// ended first) / not_observable (nothing connected can show it, or three checks in a row couldn't tell). A confirmed
// claim can still fail on a later check. A claim not confirmed or failing wakes the model: its report is kept here.
// Pure; the claim's row keeps the snapshot.
import { CHECK_VERDICTS, Evidence, type CheckVerdict, type ClaimState } from '@agentlab/core/watch';
import { and, assign, initialTransition, setup, transition, type SnapshotFrom } from 'xstate';
import { z } from 'zod';

export { CLAIM_STATES, type ClaimState } from '@agentlab/core/watch';

export const CONFIRM_AFTER = 2; // checks in a row that saw it working
export const UNCLEAR_AFTER = 3; // checks in a row that couldn't tell

// Loose: a saved context keeps the keys an older version wrote.
export const ClaimContext = z.looseObject({
  verdict: z.enum([...CHECK_VERDICTS, '']), // the last check's
  checkedAt: z.number(), // epoch seconds of the last check, 0 before the first
  working: z.number(), // checks in a row that saw it working
  unclear: z.number(), // checks in a row that couldn't tell
  evidence: z.array(Evidence),
  detail: z.string(), // why it is in its state, in words
  report: z.string(), // the model's look into it
});
export type ClaimContext = z.infer<typeof ClaimContext>;

export type ClaimEvent =
  | { type: 'arm' } // released: its checks start
  | { type: 'unobservable'; why: string }
  | { type: 'checked'; verdict: CheckVerdict; why: string; evidence: Evidence[]; at: number }
  | { type: 'unconfirmed'; detail: string } // the window ended before it was confirmed
  | { type: 'report'; text: string };

const verdictIs = (v: CheckVerdict) => ({ type: 'verdictIs' as const, params: { v } });

export const claimMachine = setup({
  types: { context: {} as ClaimContext, events: {} as ClaimEvent },
  guards: {
    verdictIs: ({ event }, params: { v: CheckVerdict }) => event.type === 'checked' && event.verdict === params.v,
    confirms: ({ context }) => context.working + 1 >= CONFIRM_AFTER,
    unseen: ({ context }) => context.unclear + 1 >= UNCLEAR_AFTER,
  },
  actions: {
    checked: assign(({ context, event }) => {
      if (event.type !== 'checked') return {};
      return {
        verdict: event.verdict,
        checkedAt: event.at,
        working: event.verdict === 'working' ? context.working + 1 : 0,
        unclear: event.verdict === 'unclear' ? context.unclear + 1 : 0,
        evidence: event.evidence.slice(0, 5),
        detail: event.why.slice(0, 500),
      };
    }),
    detail: assign(({ event }) =>
      'detail' in event
        ? { detail: event.detail.slice(0, 500) }
        : 'why' in event
          ? { detail: event.why.slice(0, 500) }
          : {},
    ),
    report: assign(({ event }) => (event.type === 'report' ? { report: event.text.slice(0, 2000) } : {})),
  },
}).createMachine({
  id: 'claim',
  initial: 'proposed',
  context: { verdict: '', checkedAt: 0, working: 0, unclear: 0, evidence: [], detail: '', report: '' },
  states: {
    proposed: {
      on: {
        arm: { target: 'watching' },
        unobservable: { target: 'not_observable', actions: 'detail' },
      },
    },
    watching: {
      on: {
        checked: [
          { guard: verdictIs('not_working'), target: 'failing', actions: 'checked' },
          { guard: and([verdictIs('working'), 'confirms']), target: 'confirmed', actions: 'checked' },
          { guard: and([verdictIs('unclear'), 'unseen']), target: 'not_observable', actions: 'checked' },
          { actions: 'checked' },
        ],
        unconfirmed: { target: 'not_confirmed', actions: 'detail' },
        unobservable: { target: 'not_observable', actions: 'detail' },
      },
    },
    confirmed: {
      on: {
        checked: [{ guard: verdictIs('not_working'), target: 'failing', actions: 'checked' }, { actions: 'checked' }],
      },
    },
    not_confirmed: { on: { report: { actions: 'report' } } },
    failing: { on: { checked: { actions: 'checked' }, report: { actions: 'report' } } },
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

// Whether its checks still judge it.
export function claimChecked(state: ClaimState): boolean {
  return state === 'watching' || state === 'confirmed' || state === 'failing';
}

// Settled for the verdict: it will not change on its own any more.
export function claimSettled(state: ClaimState): boolean {
  return state !== 'proposed' && state !== 'watching';
}
