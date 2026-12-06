import type { AgentCard, AgentOnline, NowAgent, Tone } from '../api/types';
import { AGENT_STATES, agentState, ONLINE } from './agentState';
import { resumesLabel } from './companion';
import { ago, plural } from './format';

// Every agent at a glance on a desktop's Agents page: whether it is there, what it is doing, whether it needs you,
// and its live counts. Counts only, never what a chat is about; someone else's agent shows only whether it is up.

export interface Glance {
  /** The one word for where it stands, with its tone: Working, Waiting on you, Stuck, Online, Offline... */
  label: string;
  tone: Exclude<Tone, '' | 'accent'>;
  live: boolean;
  /** Why it isn't working, or that its chats aren't yours to see: '' when its counts say it all. */
  line: string;
  /** "Active now", "Active 3 min ago", or '' when not known. */
  since: string;
  /** What holds its chats: paused for a usage limit, failing. */
  notes: { tone: 'warn' | 'bad'; text: string }[];
}

const DOWN_LINE: Record<Exclude<AgentOnline, 'online'>, string> = {
  starting: 'Starting up.',
  'not answering': 'Its container runs, but the agent isn’t answering.',
  offline: 'Its container is stopped.',
};

export const OTHERS_LINE = 'You see whether it’s up, never its chats.';

export function glanceOf(a: AgentCard, now: NowAgent | undefined, at = Date.now() / 1000): Glance {
  const state = a.state ?? (a.online ? 'online' : 'offline');
  const there = ONLINE[state];
  const plain = { label: there.label, tone: there.tone, live: false, since: '', notes: [] };
  if (state !== 'online') return { ...plain, line: DOWN_LINE[state] };
  if (!now) return { ...plain, line: a.mine === false ? OTHERS_LINE : '' };
  const work = agentState(now);
  const busy = now.running + now.background > 0;
  const since = busy ? 'Active now' : now.lastAt ? `Active ${ago(now.lastAt, at)}` : 'No chats yet';
  const failing = Math.max(0, now.failed - now.recovered);
  const notes: Glance['notes'] = [];
  if (failing)
    notes.push({
      tone: 'bad',
      text: `${plural(failing, 'chat')} failed in the last 6 h${now.recovered ? ` · ${now.recovered} recovered` : ''}`,
    });
  if (now.limited) notes.push({ tone: 'warn', text: pausedLine(now, at) });
  // the only thing it waits on besides you is a usage limit's reset: say so in one word
  const shown =
    work.state === 'done'
      ? { label: there.label, tone: there.tone }
      : work.state === 'someone'
        ? { label: 'Paused', tone: 'idle' as const }
        : AGENT_STATES[work.state];
  return { label: shown.label, tone: shown.tone, live: work.state === 'working', line: '', since, notes };
}

export interface Stat {
  label: string;
  value: number;
  /** The tone its number takes when it isn't 0. */
  tone?: 'info' | 'warn' | 'bad';
}

/** An agent's live counts: chats working, asking you, done and still failing in the last 6 hours. */
export function statsOf(now: NowAgent): Stat[] {
  return [
    { label: 'Working', value: now.running + now.background, tone: 'info' },
    { label: 'Asking you', value: now.waiting, tone: 'warn' },
    { label: 'Done, 6 h', value: now.done },
    { label: 'Failed, 6 h', value: Math.max(0, now.failed - now.recovered), tone: 'bad' },
  ];
}

/** "2 chats paused for the usage limit · resumes 2:05 PM". */
function pausedLine(now: NowAgent, at: number): string {
  return `${plural(now.limited, 'chat')} paused for the usage limit · ${resumesLabel(now.resumesAt, at)}`;
}

export interface Totals {
  working: number;
  you: number;
  paused: number;
  stuck: number;
  online: number;
  agents: number;
  live: number;
  companions: number;
}

/** The whole fleet's counts: your agents' chats, what waits on you (chats and companions), who is up. */
export function totalsOf(
  agents: readonly AgentCard[],
  nows: readonly NowAgent[],
  companionWaiting: (name: string) => number,
): Totals {
  const people = agents.filter((a) => !a.host);
  const companions = agents.flatMap((a) => a.companions ?? []);
  const sum = (f: (n: NowAgent) => number) => nows.reduce((n, x) => n + f(x), 0);
  return {
    working: sum((n) => n.running + n.background),
    you: sum((n) => n.waiting) + companions.reduce((n, c) => n + companionWaiting(c.name), 0),
    paused: sum((n) => n.limited),
    stuck: sum((n) => Math.max(0, n.failed - n.recovered)),
    online: people.filter((a) => (a.state ?? (a.online ? 'online' : 'offline')) === 'online').length,
    agents: people.length,
    live: companions.filter((c) => c.live).length,
    companions: companions.length,
  };
}
