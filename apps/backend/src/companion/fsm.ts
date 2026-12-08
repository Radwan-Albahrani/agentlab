// Explicit state machines for the companion's records (saved as JSON by state.ts). Each Machine is an XState machine
// whose events are the moves between its states: a record's state changes only as `rec.state = M.to(rec.state, new)`,
// and to() refuses any move the machine doesn't have with IllegalStateError, a bug, never something to work around.
// machine.ts (tasks), ledger.ts (items) and the machines below are the whole of the companion's lifecycle state.
import type { ChannelState, DecisionState, FileState } from '@agentlab/core/companion-model';
import { Machine } from '@agentlab/platform/chat/fsm';

export { IllegalStateError, Machine } from '@agentlab/platform/chat/fsm';

export type DraftState = 'pending' | 'posted' | 'revising' | 'editing' | 'discarded';
export type AskState = 'pending' | 'approved' | 'declined';
export type PollState = 'open' | 'closed';
export type RetryState = 'idle' | 'waiting' | 'sent';
export type ReviewState =
  'queued' | 'reviewing' | 'waiting' | 'paused' | 'asked' | 'approved' | 'changes' | 'failed' | 'stopped';
export type StackState = 'reviewing' | 'done' | 'stopped';
export type CopyState = 'copied' | 'edited' | 'deleted' | 'failed';

// A product-update draft, by its folder: pending (previewed), posted, revising (a chat rewrites the posted update),
// editing (the rewrite is previewed: update the post in place, or keep it), discarded.
export const DRAFT = new Machine<DraftState>('draft', {
  pending: ['posted', 'discarded'],
  posted: ['revising'],
  revising: ['editing'],
  editing: ['posted'],
  discarded: [],
});

// A decision the hub answered: deciding (the same handler as the chat app's button runs), approved / declined, stale
// (it was no longer waiting: nothing was done), failed (the handler raised; it still waits in the chat app).
export const DECISION = new Machine<DecisionState>('decision', {
  waiting: ['deciding'],
  deciding: ['approved', 'declined', 'stale', 'failed'],
  approved: [],
  declined: [],
  stale: [],
  failed: [],
});

// A chat app's connection. An app starts in needs_setup, paused or connecting; a paused or unset app is never live at
// once, and a lost connection comes back through connecting, never straight to pairing.
export const CHANNEL = new Machine<ChannelState>('channel', {
  needs_setup: ['connecting', 'paused'],
  connecting: ['pairing', 'live', 'down', 'needs_setup', 'paused'],
  pairing: ['live', 'down', 'connecting', 'needs_setup', 'paused'],
  live: ['down', 'pairing', 'connecting', 'needs_setup', 'paused'],
  down: ['live', 'connecting', 'needs_setup', 'paused'],
  paused: ['connecting', 'needs_setup'],
});

// An ask in the requests channel: the owner approves or declines it once.
export const ASK = new Machine<AskState>('ask', { pending: ['approved', 'declined'], approved: [], declined: [] });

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

// A file the agent attached to a message: the gate decides the first state, the message's fate the last.
export const ATTACHMENT = new Machine<FileState>('attachment', {
  ready: ['sent', 'failed', 'withheld'],
  held: [],
  sent: [],
  failed: [],
  withheld: [],
});

// A task's automatic retry after a transient model failure: idle, waiting ("continue" due at `at`), sent.
export const RETRY = new Machine<RetryState>('retry', {
  idle: ['waiting'],
  waiting: ['sent', 'idle'],
  sent: ['idle'],
});

export const POLL = new Machine<PollState>('poll', { open: ['closed'], closed: [] });

// One message of a colleague's thread, copied into the case's copy thread.
export const COPY = new Machine<CopyState>('copy', {
  copied: ['edited', 'deleted'],
  edited: ['edited', 'deleted'],
  deleted: [],
  failed: ['copied', 'failed', 'deleted'],
});
