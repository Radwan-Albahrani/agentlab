// A hit's way to a fix, as a machine: triage (the wake reads the evidence) -> drafting (the same chat, on the default
// model, writes the fix in its own worktree) -> pr_open (a draft PR as the owner) -> reviewed (the companion's review as
// its GitHub App, or the agent's own) -> waiting_owner (one card: Merge / Not now) -> merging (6 s for an Undo) ->
// merge_running (GitHub merges it; no Undo) -> merged. Triage may end
// it at once (dismissed: noise or not this PR, or an issue of this PR that another issue's fix PR covers: coveredBy);
// the owner may decline; failed says why. Nothing merges without the
// owner's tap, and the merge runs as the owner. Pure; the hit's row keeps the snapshot.
import type { FixState } from '@agentlab/core/watch';
import { assign, initialTransition, setup, transition, type SnapshotFrom } from 'xstate';

export { FIX_STATES, type FixState } from '@agentlab/core/watch';

export interface FixPr {
  repo: string;
  number: number;
  url: string;
}

export interface FixContext {
  verdict: '' | 'ours' | 'not_ours' | 'noise';
  summary: string; // triage's words: what broke and why
  pr: FixPr | null;
  sha: string; // the commit the review saw (the head when it was opened, without a review): the merge takes only it
  review: '' | 'approve' | 'changes' | 'none';
  reviewUrl: string;
  why: string; // why it failed, or the last merge refusal
  by: string; // who merged or declined
  approval: string; // the owner's signed Merge (approval.ts), read again before GitHub is asked to merge
  coveredBy: string; // the hit whose fix PR also fixes this one, '' when it has its own
}

export type FixEvent =
  | { type: 'verdict'; verdict: 'ours' | 'not_ours' | 'noise'; summary: string }
  | { type: 'covered'; by: string; summary: string } // ours too, but the fix PR of the hit `by` fixes it together
  | { type: 'pr_opened'; pr: FixPr; sha: string }
  | { type: 'reviewed'; verdict: 'approve' | 'changes'; url: string; sha: string } // sha: the commit the review saw
  | { type: 'review_skipped'; why: string } // no companion could review it: the owner reads it themselves
  | { type: 'offered' } // the owner's card is out
  | { type: 'merge'; by: string; approval: string } // approval: the owner's signed Merge, checked again when it runs
  | { type: 'undo' } // the owner took the merge back within its 6 s
  | { type: 'run' } // the 6 s are over: GitHub is asked to merge, too late for an Undo
  | { type: 'merged' }
  | { type: 'merge_failed'; why: string }
  | { type: 'decline'; by: string }
  | { type: 'failed'; why: string }
  | { type: 'stopped'; why: string }; // the owner stopped the watch: nothing more runs or is offered

// Every fix not yet merging on GitHub ends with its watch.
const STOPPED = { stopped: { target: 'dismissed', actions: 'why' } } as const;

export const fixMachine = setup({
  types: { context: {} as FixContext, events: {} as FixEvent },
  guards: { ours: ({ event }) => event.type === 'verdict' && event.verdict === 'ours' },
  actions: {
    verdict: assign(({ event }) =>
      event.type === 'verdict' ? { verdict: event.verdict, summary: event.summary.slice(0, 2000) } : {},
    ),
    covered: assign(({ event }) =>
      event.type === 'covered'
        ? { verdict: 'ours' as const, summary: event.summary.slice(0, 2000), coveredBy: event.by }
        : {},
    ),
    pr: assign(({ event }) => (event.type === 'pr_opened' ? { pr: event.pr, sha: event.sha } : {})),
    reviewed: assign(({ event }) =>
      event.type === 'reviewed'
        ? { review: event.verdict, reviewUrl: event.url, sha: event.sha }
        : event.type === 'review_skipped'
          ? { review: 'none' as const, why: event.why.slice(0, 500) }
          : {},
    ),
    by: assign(({ event }) =>
      event.type === 'merge'
        ? { by: event.by, approval: event.approval }
        : event.type === 'decline'
          ? { by: event.by }
          : {},
    ),
    why: assign(({ event }) => ('why' in event ? { why: event.why.slice(0, 500) } : {})),
  },
}).createMachine({
  id: 'fix',
  initial: 'triage',
  context: {
    verdict: '',
    summary: '',
    pr: null,
    sha: '',
    review: '',
    reviewUrl: '',
    why: '',
    by: '',
    approval: '',
    coveredBy: '',
  },
  states: {
    triage: {
      on: {
        verdict: [
          { guard: 'ours', target: 'drafting', actions: 'verdict' },
          { target: 'dismissed', actions: 'verdict' },
        ],
        covered: { target: 'dismissed', actions: 'covered' },
        failed: { target: 'failed', actions: 'why' },
        ...STOPPED,
      },
    },
    drafting: {
      on: { pr_opened: { target: 'pr_open', actions: 'pr' }, failed: { target: 'failed', actions: 'why' }, ...STOPPED },
    },
    pr_open: {
      on: {
        reviewed: { target: 'reviewed', actions: 'reviewed' },
        review_skipped: { target: 'reviewed', actions: 'reviewed' },
        failed: { target: 'failed', actions: 'why' },
        ...STOPPED,
      },
    },
    reviewed: { on: { offered: { target: 'waiting_owner' }, ...STOPPED } },
    waiting_owner: {
      on: {
        merge: { target: 'merging', actions: 'by' },
        decline: { target: 'declined', actions: 'by' },
        merged: { target: 'merged' }, // the owner merged it on GitHub
        ...STOPPED,
      },
    },
    merging: {
      on: {
        run: { target: 'merge_running' },
        undo: { target: 'waiting_owner' },
        merge_failed: { target: 'waiting_owner', actions: 'why' }, // its job out of tries before it ran
        ...STOPPED,
      },
    },
    merge_running: {
      on: {
        merged: { target: 'merged' },
        merge_failed: { target: 'waiting_owner', actions: 'why' },
      },
    },
    merged: { type: 'final' },
    dismissed: { type: 'final' },
    declined: { type: 'final' },
    failed: { type: 'final' },
  },
});

export type FixSnapshot = SnapshotFrom<typeof fixMachine>;

export function freshFix(): FixSnapshot {
  return initialTransition(fixMachine)[0];
}

export function restoreFix(state: FixState, context: FixContext): FixSnapshot {
  // rows saved before coveredBy existed lack it
  return fixMachine.resolveState({ value: state, context: { ...context, coveredBy: context.coveredBy || '' } });
}

export function fixState(snapshot: FixSnapshot): FixState {
  return snapshot.value;
}

// The next snapshot; an event its state does not take is a bug, so it throws.
export function moveFix(snapshot: FixSnapshot, event: FixEvent): FixSnapshot {
  if (!snapshot.can(event)) throw new Error(`a fix ${fixState(snapshot)} cannot take ${event.type}`);
  return transition(fixMachine, snapshot, event)[0];
}

export function fixOver(state: FixState): boolean {
  return state === 'merged' || state === 'dismissed' || state === 'declined' || state === 'failed';
}
