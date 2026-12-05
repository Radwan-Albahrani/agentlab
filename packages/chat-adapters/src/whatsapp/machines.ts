// The WhatsApp adapter's own records' machines.
import { Machine } from '../fsm.ts';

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
