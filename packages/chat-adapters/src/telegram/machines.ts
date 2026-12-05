// The Telegram adapter's own records' machines.
import { Machine } from '../fsm.ts';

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
