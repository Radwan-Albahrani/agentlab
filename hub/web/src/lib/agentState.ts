import type { AgentOnline, CaseItem, NowAgent, Task, Tone } from '../api/types';
import { ITEM_PILL, resumesLabel, WAITING } from './companion';
import { capitalize, plural } from './format';

/** Where an agent's work stands, the one set every screen uses (Home, the agent page, a companion's Work, cards). */
export type AgentState = 'working' | 'you' | 'someone' | 'done' | 'stuck';

export const AGENT_STATES: Record<AgentState, { label: string; tone: Exclude<Tone, ''>; icon: string }> = {
  working: { label: 'Working', tone: 'info', icon: 'bot' },
  you: { label: 'Waiting on you', tone: 'warn', icon: 'alert' },
  someone: { label: 'Waiting on someone', tone: 'idle', icon: 'clock' },
  done: { label: 'Done', tone: 'ok', icon: 'check' },
  stuck: { label: 'Stuck', tone: 'bad', icon: 'x' },
};

/** Whether an agent is there at all (hub/domains.py agent_state), the same word and tone on every screen: green only
 * when its container is up and it answers. */
export const ONLINE: Record<AgentOnline, { label: string; tone: 'ok' | 'warn' | 'bad' }> = {
  online: { label: 'Online', tone: 'ok' },
  starting: { label: 'Starting', tone: 'warn' },
  'not answering': { label: 'Not answering', tone: 'warn' },
  offline: { label: 'Offline', tone: 'bad' },
};

/** Working with no new step for this long reads "no update for …". */
export const QUIET_S = 40;

/** A task's state: the companion's phase (companion/bot/machine.py) first, its status for a companion too old to say. */
export function taskState(t: Task): AgentState {
  if (t.status === 'waiting' || t.phase === 'waiting_owner') return 'you';
  if (t.phase === 'waiting_answer') return t.party === 'owner' ? 'you' : 'someone';
  if (t.status === 'paused' || t.phase === 'paused') return 'someone'; // the usage limit, which lifts on its own
  if (t.status === 'failed' || t.phase === 'failed') return 'stuck';
  if (t.status === 'working') return 'working';
  return 'done';
}

/** What it did last, from its newest ledger item. */
function itemStep(it: CaseItem): string {
  const to = it.label || it.to || 'the thread';
  if (it.kind === 'in') return it.private ? 'Read your message' : `Read the message from ${it.label || 'them'}`;
  if (it.kind === 'final') return 'Answered';
  if (it.kind === 'message')
    return it.state === 'sent' ? `Wrote to ${to}` : `Message to ${to}: ${ITEM_PILL[it.state][0].toLowerCase()}`;
  if (it.kind === 'approval') return `${it.action || 'A change'}: ${ITEM_PILL[it.state][0].toLowerCase()}`;
  if (it.kind === 'review') return 'Reviewed the pull request';
  return `${capitalize(it.kind.replace('_', ' '))}: ${ITEM_PILL[it.state][0].toLowerCase()}`;
}

/** The step a task is on: why it waits, when a pause lifts, or what it did last. */
export function taskStep(t: Task, now: number): string {
  if (t.status === 'waiting') return WAITING[t.waiting]?.label ?? 'Needs you';
  if (t.status === 'paused' || t.phase === 'paused') return `Usage limit, ${resumesLabel(t.resumesAt, now)}`;
  if (t.phase === 'waiting_answer') return 'Asked a question';
  const last = t.items.at(-1);
  return last ? itemStep(last) : '';
}

/** When a task last moved: its newest ledger item, else when it started. */
export const lastMove = (t: Task) => Math.max(t.items.at(-1)?.at ?? 0, t.startedAt);

/** An agent's state from its live counts (never what its chats are about), with those counts as its step. */
export function agentState(a: NowAgent): { state: AgentState; step: string } {
  const busy = a.running + a.background;
  if (a.waiting) return { state: 'you', step: `${plural(a.waiting, 'chat')} asking you${busy ? ` · ${busy} working` : ''}` };
  if (busy) return { state: 'working', step: plural(busy, 'chat') };
  const paused = a.limited ? `${plural(a.limited, 'chat')} paused for the usage limit · ${resumesLabel(a.resumesAt)}` : '';
  if (a.failed)
    return { state: 'stuck', step: `${plural(a.failed, 'chat')} failed in the last 6 h${paused ? ` · ${paused}` : ''}` };
  if (paused) return { state: 'someone', step: paused };
  return { state: 'done', step: a.done ? `${a.done} done in the last 6 h` : 'nothing running' };
}
