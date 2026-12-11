// The companion's review lifecycles, each a real XState machine: a review as its line on a batch card shows it, and a
// GitHub stack under review. A state is written only as `e.state = applyState(REVIEW, e.state, { type: ... })`
// (@agentlab/platform/utils/machine), and an event the state has no way out for throws, a bug, never something to
// work around. The hand-over of the agent's own pull request is another one (handover.machine.ts).
import { applyState, IllegalStateError, known } from '@agentlab/platform/utils/machine';
import { setup, type EventFromLogic } from 'xstate';

export type ReviewState =
  'queued' | 'reviewing' | 'waiting' | 'paused' | 'asked' | 'approved' | 'changes' | 'failed' | 'stopped';
export type StackState = 'reviewing' | 'done' | 'stopped';

export interface ReviewEvent {
  type: 'review' | 'wait' | 'pause' | 'ask' | 'approve' | 'request_changes' | 'fail' | 'stop';
}

// The event that moves a review to each state; nothing moves one to queued, where it starts.
const REVIEW_EVENT: Readonly<Partial<Record<ReviewState, ReviewEvent['type']>>> = {
  reviewing: 'review',
  waiting: 'wait',
  paused: 'pause',
  asked: 'ask',
  approved: 'approve',
  changes: 'request_changes',
  failed: 'fail',
  stopped: 'stop',
};

// A pull request in a review batch, as its card line shows it. queued: its review job waits (the job says for what);
// reviewing: its chat is running; waiting: the chat asked the owner; paused: a usage limit; asked: the run ended on a
// question; approved | changes: published; failed; stopped. asked, failed and stopped reopen when the chat runs again,
// or end otherwise after all; a published review publishes again when re-run.
const LIVE: ReviewState[] = ['reviewing', 'waiting', 'paused'];
export const REVIEW_ENDS: ReviewState[] = ['approved', 'changes', 'failed', 'stopped', 'asked'];

function eventTo(state: ReviewState): ReviewEvent['type'] {
  const type = REVIEW_EVENT[state];
  if (!type) throw new IllegalStateError(`review: nothing moves to ${state}`);
  return type;
}

// What a reopening state takes: any other live or end state.
function reopens(from: ReviewState): Record<string, ReviewState> {
  const to = [...LIVE, ...REVIEW_ENDS].filter((s) => s !== from);
  return Object.fromEntries(to.map((s) => [eventTo(s), s]));
}

// What a published review takes: another verdict, or the same again.
const PUBLISHED = { approve: 'approved', request_changes: 'changes' } as const;

export const REVIEW = setup({ types: { events: {} as ReviewEvent } }).createMachine({
  id: 'review',
  initial: 'queued',
  states: {
    queued: { on: { review: 'reviewing', fail: 'failed', stop: 'stopped' } }, // stopped: a Docket hand-over withdrawn before its review started
    reviewing: { on: reopens('reviewing') },
    waiting: { on: reopens('waiting') },
    paused: { on: reopens('paused') },
    asked: { on: reopens('asked') },
    failed: { on: reopens('failed') },
    stopped: { on: reopens('stopped') },
    approved: { on: PUBLISHED },
    changes: { on: PUBLISHED },
  },
});

// A stored review state, checked: anything REVIEW doesn't name raises.
export function reviewState(state: string | null | undefined): ReviewState {
  return known(REVIEW, state) as ReviewState;
}

// The state a review stored in `from` is in after it moves to `to`.
export function moveReview(from: string | undefined, to: ReviewState): ReviewState {
  return applyState(REVIEW, from, { type: eventTo(to) }) as ReviewState;
}

// A GitHub stack under review, one PR at a time, bottom up.
export const STACK = setup({
  types: { events: {} as { type: 'finish' } | { type: 'stop' } },
}).createMachine({
  id: 'stack',
  initial: 'reviewing',
  states: { reviewing: { on: { finish: 'done', stop: 'stopped' } }, done: {}, stopped: {} },
});

// The state a stack stored in `state` is in after `event`.
export function moveStack(state: string | undefined, event: EventFromLogic<typeof STACK>): StackState {
  return applyState(STACK, state, event) as StackState;
}
