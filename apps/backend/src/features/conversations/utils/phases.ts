// Where a conversation stands, in seven words, whatever it is: the head's status line, the hub's chip, the digest and
// Needs you all say it from this one model.
import type { Phase as TaskPhase } from '@agentlab/core/companion-model';
import type { ConversationPhase as Phase } from '@agentlab/core/conversation-rules';

export type { Phase };

// The phase a task's own phase stands for ('' is a row written before phases: it works).
export function phaseOf(task: TaskPhase | ''): Phase {
  switch (task) {
    case 'waiting_owner':
    case 'waiting_answer':
      return 'held';
    case 'paused':
      return 'stalled';
    case 'answered':
      return 'sent';
    case 'nothing_to_do':
    case 'stopped':
      return 'done';
    case 'failed':
      return 'failed';
    case 'working':
    case '':
      return 'drafting';
  }
}

// What a phase needs to be said: when it was reached, what waits, why it is stalled or failed, how it ended.
export interface Line {
  me: string; // the companion's name
  at: string; // when, in words ('2:30 PM')
  held?: { n: number; question: boolean }; // held: what waits on the owner (a question the agent asked, or n items)
  talk?: string; // held: where to answer (a link text)
  why?: string; // stalled or failed: the reason
  ended?: 'nothing' | 'stopped' | 'rejected' | 'declined' | 'closed'; // done: how
  to?: string; // sent or closed: who it went to, or was not sent to
}

export function line(phase: Phase, f: Line): string {
  const why = f.why ? `: ${f.why}` : '';
  const talk = f.talk ?? 'the thread';
  switch (phase) {
    case 'asked':
      return `:inbox_tray: Asked at ${f.at}`;
    case 'drafting':
      return `:seedling: ${f.me} is working on it`;
    case 'held': {
      const n = f.held?.n ?? 1;
      return f.held?.question
        ? `:grey_question: ${f.me} asked you something in ${talk}`
        : `:hourglass_flowing_sand: Waiting for you: ${n} item${n === 1 ? '' : 's'} in ${talk}`;
    }
    case 'sent':
      return f.to ? `:white_check_mark: Sent to ${f.to} at ${f.at}` : `:white_check_mark: Answered at ${f.at}`;
    case 'failed':
      return `:x: Failed at ${f.at}${why}`;
    case 'stalled':
      return `:double_vertical_bar: ${f.why || 'Paused for the usage limit'}`;
    case 'done':
      if (f.ended === 'stopped') return `:black_square_for_stop: Stopped at ${f.at}`;
      if (f.ended === 'rejected') return ':x: Rejected · nothing changed';
      if (f.ended === 'declined') return ':no_entry_sign: Declined';
      if (f.ended === 'closed') return `:black_square_for_stop: Closed · nothing sent to ${f.to ?? 'them'}`;
      if (f.ended === 'nothing') return `:white_check_mark: Nothing to do · ${f.at}`;
      return `:white_check_mark: Done at ${f.at}`;
  }
}
