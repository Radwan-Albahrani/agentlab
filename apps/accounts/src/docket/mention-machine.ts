// A companion's @mention run as a machine: which state it may go to from which, on what fact. Pure: the mention-run
// job does the side effects (the chat, the reply's comment) and sends it what happened; a move it does not allow
// throws. Its snapshot is kept on the mention's row in runs.db, so a job picked up again goes on from it.
//
//   dispatched -> started (its chat runs) -> reminded (the chat ended without a reply: told once) -> replied (handed
//   over) -> answered (posted as its comment); a chat still going after GIVE_UP_S is overdue and stopped: failed, or
//   stuck when T3 would not stop it (its owner stops it in T3). failed: it could not go on, with why.
import { assign, initialTransition, setup, transition, type SnapshotFrom } from 'xstate';

export const MENTION_STATES = [
  'dispatched',
  'started',
  'reminded',
  'replied',
  'overdue',
  'answered',
  'failed',
  'stuck',
] as const;
export type MentionState = (typeof MENTION_STATES)[number];

export interface MentionContext {
  thread: string;
  started: number; // when its chat started, for GIVE_UP_S
  reply: string;
  why: string; // why it failed or is stuck
}

export type MentionEvent =
  | { type: 'chat'; thread: string; at: number } // its chat started, or the thread's earlier chat took the follow-up
  | { type: 'ended_silent' } // the chat ended without handing over a reply
  | { type: 'replied'; reply: string }
  | { type: 'overdue' } // GIVE_UP_S passed with the chat still going
  | { type: 'chat_stopped' }
  | { type: 'chat_unstopped'; why: string }
  | { type: 'posted' }
  | { type: 'fail'; why: string };

const OVERDUE = { overdue: { target: 'overdue' } } as const;

export const mentionMachine = setup({
  types: { context: {} as MentionContext, events: {} as MentionEvent },
  actions: {
    chat: assign(({ event }) => (event.type === 'chat' ? { thread: event.thread, started: event.at } : {})),
    reply: assign({ reply: ({ context, event }) => (event.type === 'replied' ? event.reply : context.reply) }),
    why: assign({
      why: (_, params: { why?: string }) => params.why ?? '',
    }),
    eventWhy: assign({
      why: ({ event }) => (event.type === 'fail' || event.type === 'chat_unstopped' ? event.why.slice(0, 2000) : ''),
    }),
  },
}).createMachine({
  id: 'mention',
  initial: 'dispatched',
  context: { thread: '', started: 0, reply: '', why: '' },
  states: {
    dispatched: {
      on: { chat: { target: 'started', actions: 'chat' }, fail: { target: 'failed', actions: 'eventWhy' } },
    },
    started: {
      on: { ended_silent: { target: 'reminded' }, replied: { target: 'replied', actions: 'reply' }, ...OVERDUE },
    },
    reminded: {
      on: {
        ended_silent: {
          target: 'failed',
          actions: { type: 'why', params: { why: 'the chat ended without an answer' } },
        },
        replied: { target: 'replied', actions: 'reply' },
        ...OVERDUE,
      },
    },
    replied: { on: { posted: { target: 'answered' }, fail: { target: 'failed', actions: 'eventWhy' } } },
    overdue: {
      on: {
        chat_stopped: { target: 'failed', actions: { type: 'why', params: { why: 'it took over an hour' } } },
        chat_unstopped: { target: 'stuck', actions: 'eventWhy' },
      },
    },
    answered: { type: 'final' },
    failed: { type: 'final' },
    stuck: { type: 'final' },
  },
});

export type MentionSnapshot = SnapshotFrom<typeof mentionMachine>;

export function freshMention(): MentionSnapshot {
  return initialTransition(mentionMachine)[0];
}

export function restoreMention(state: MentionState, context: MentionContext): MentionSnapshot {
  return mentionMachine.resolveState({ value: state, context });
}

export function mentionState(snapshot: MentionSnapshot): MentionState {
  return snapshot.value;
}

// The next snapshot; an event its state does not take is a bug, so it throws.
export function moveMention(snapshot: MentionSnapshot, event: MentionEvent): MentionSnapshot {
  if (!snapshot.can(event)) throw new Error(`a mention run ${mentionState(snapshot)} cannot take ${event.type}`);
  return transition(mentionMachine, snapshot, event)[0];
}

// What the Docket service hears of a state (null: one it does not show); stuck is a failure saying its chat goes on.
export function reportOf(
  snapshot: MentionSnapshot,
): { state: 'started' | 'answered' | 'failed'; reason?: string } | null {
  const { why } = snapshot.context;
  switch (mentionState(snapshot)) {
    case 'started':
      return { state: 'started' };
    case 'answered':
      return { state: 'answered' };
    case 'failed':
      return { state: 'failed', reason: why };
    case 'stuck':
      return {
        state: 'failed',
        reason: `it took over an hour, and its T3 chat could not be stopped (${why}): stop it in T3`,
      };
    case 'dispatched':
    case 'reminded':
    case 'replied':
    case 'overdue':
      return null;
  }
}
