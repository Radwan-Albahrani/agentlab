// Explicit state machines for the companion's records (saved as JSON by state.ts). Each Machine is an XState machine
// whose events are the moves between its states: a record's state changes only as `rec.state = M.to(rec.state, new)`,
// and to() refuses any move the machine doesn't have with IllegalStateError, a bug, never something to work around.
// machine.ts (tasks), ledger.ts (items) and the machines below are the whole of the companion's lifecycle state.
import type { ChannelState, DecisionState, FileState } from '@agentlab/companion-store';
import { createMachine, type AnyStateMachine } from 'xstate';

export class IllegalStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IllegalStateError';
  }
}

export class Machine<S extends string> {
  readonly name: string;
  readonly moves: ReadonlyMap<S, ReadonlySet<S>>;
  private readonly machine: AnyStateMachine;

  constructor(name: string, moves: Readonly<Record<S, readonly S[]>>) {
    this.name = name;
    const table = new Map<S, ReadonlySet<S>>();
    for (const [from, to] of Object.entries(moves) as [S, readonly S[]][]) table.set(from, new Set(to));
    for (const to of table.values()) {
      const unknown = [...to].filter((s) => !table.has(s));
      if (unknown.length)
        throw new IllegalStateError(`${name}: a move to an unknown state ${unknown.sort().join(', ')}`);
    }
    this.moves = table;
    const states: Record<string, { on: Record<string, string> }> = {};
    for (const [from, to] of table) {
      states[from] = { on: Object.fromEntries([...to].map((t) => [`to.${t}`, t])) };
    }
    const first = [...table.keys()][0];
    this.machine = createMachine({ id: name, initial: first, states });
  }

  // A stored state, checked: anything the machine doesn't name raises.
  of(state: string | null | undefined): S {
    if (state === null || state === undefined || !this.moves.has(state as S)) {
      throw new IllegalStateError(`${this.name} in no known state: ${JSON.stringify(state ?? null)}`);
    }
    return state as S;
  }

  is(state: string | null | undefined, ...states: S[]): boolean {
    return states.includes(this.of(state));
  }

  // The state a new record starts in (or an old record is read as).
  first(state: S): S {
    return this.of(state);
  }

  can(state: string | null | undefined, to: S): boolean {
    const snapshot = this.machine.resolveState({ value: this.of(state), context: undefined });
    return snapshot.can({ type: `to.${to}` });
  }

  // `next`, when the machine allows the move from `state` to it.
  to(state: string | null | undefined, next: S): S {
    const old = this.of(state);
    if (!this.can(old, next)) throw new IllegalStateError(`${this.name}: ${old} -> ${next}`);
    return next;
  }
}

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
  queued: ['reviewing', 'failed'],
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

export type CallStatusState = 'working' | 'done' | 'in_t3' | 'answer' | 'moved';
export type StatusDueState = 'due' | 'sent' | 'off';

// A WhatsApp call's one status message: working (it says how long, edited as the work goes on), then its end: done or
// in_t3 (its last word, never edited again), answer (edited into the answer itself), or moved (a fresh one took over
// once WhatsApp no longer allowed the edit).
export const CALL_STATUS = new Machine<CallStatusState>('call-status', {
  working: ['done', 'in_t3', 'answer', 'moved'],
  done: [],
  in_t3: [],
  answer: [],
  moved: [],
});

// The owner's own call's status message before it shows: due STATUS_DELAY after the call, sent once that passed, off
// when the answer came or the turn ended (before it showed, it never does).
export const STATUS_DUE = new Machine<StatusDueState>('status-due', { due: ['sent', 'off'], sent: ['off'], off: [] });

export type GuestState = 'held' | 'shown' | 'answered' | 'moved';

// A Telegram guest conversation's one reply: held (the mention's query waits for its first words), shown (the reply is
// out and the turn goes on), answered (the turn ended on it), moved (continued in private: its chat starts a new one).
// A new mention in the conversation holds a new query again.
export const GUEST = new Machine<GuestState>('guest-reply', {
  held: ['held', 'shown', 'answered', 'moved'],
  shown: ['held', 'answered', 'moved'],
  answered: ['held', 'moved'],
  moved: [],
});

// One message of a colleague's thread, copied into the case's copy thread.
export const COPY = new Machine<CopyState>('copy', {
  copied: ['edited', 'deleted'],
  edited: ['edited', 'deleted'],
  deleted: [],
  failed: ['copied', 'failed', 'deleted'],
});
