// The companion's review lifecycles, each an explicit machine (the companion's `Machine`, over XState): a review as its line
// on a batch card shows it, and a GitHub stack under review. A state changes only as `e.state = REVIEW.to(e.state, next)`,
// and a move the machine doesn't have throws, a bug, never something to work around. The hand-over of the agent's own
// pull request is another one (handover.machine.ts).
import { Machine } from '@agentlab/platform/chat/fsm';

export type ReviewState =
  'queued' | 'reviewing' | 'waiting' | 'paused' | 'asked' | 'approved' | 'changes' | 'failed' | 'stopped';
export type StackState = 'reviewing' | 'done' | 'stopped';

// A pull request in a review batch, as its card line shows it. queued: its review job waits (the job says for what);
// reviewing: its chat is running; waiting: the chat asked the owner; paused: a usage limit; asked: the run ended on a
// question; approved | changes: published; failed; stopped. asked, failed and stopped reopen when the chat runs again,
// or end otherwise after all; a published review publishes again when re-run.
const LIVE: ReviewState[] = ['reviewing', 'waiting', 'paused'];
export const REVIEW_ENDS: ReviewState[] = ['approved', 'changes', 'failed', 'stopped', 'asked'];
const REOPENS: ReviewState[] = [...LIVE, 'asked', 'failed', 'stopped'];
const reviewMoves = {
  queued: ['reviewing', 'failed', 'stopped'], // stopped: a Docket hand-over withdrawn before its review started
  approved: ['approved', 'changes'],
  changes: ['approved', 'changes'],
} as Record<ReviewState, ReviewState[]>;
for (const s of REOPENS) reviewMoves[s] = [...LIVE, ...REVIEW_ENDS].filter((x) => x !== s);
export const REVIEW = new Machine<ReviewState>('review', reviewMoves);

// A GitHub stack under review, one PR at a time, bottom up.
export const STACK = new Machine<StackState>('stack', { reviewing: ['done', 'stopped'], done: [], stopped: [] });
