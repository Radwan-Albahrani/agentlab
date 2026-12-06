import type { AgentCard, AgentOnline, NowAgent, Tone } from '../api/types';
import { AGENT_STATES, agentState, ONLINE, pageOf } from './agentState';
import { chatApp, resumesLabel } from './companion';
import { ago, plural } from './format';
import { HOST_AGENT } from './hostAgent';

// The Agents page: every agent sorted by what it asks of you. Those that need you or a look come first with why,
// then those at work, then those paused for a usage limit; the healthy, idle rest fold into one quiet line. Counts
// only, never what a chat is about; someone else's agent shows only whether it and its companions are up.

export type Lane = 'attention' | 'working' | 'paused' | 'idle';

export interface FleetCompanion {
  name: string;
  title: string;
  app: string;
  /** Its chat apps, named. */
  apps: string;
  live: boolean;
  waiting: number;
  to: string;
}

export interface FleetEntry {
  name: string;
  /** What the page calls it: its name, or "Host agent". */
  title: string;
  host: boolean;
  mine: boolean;
  /** It answers: its container runs and the agent replies. */
  up: boolean;
  to: string;
  lane: Lane;
  state: { label: string; tone: Exclude<Tone, '' | 'accent'>; live: boolean };
  /** Why it is in the attention lane, in a line: what waits on you first. */
  reason?: { tone: 'warn' | 'bad'; text: string };
  /** Its chats asking you and its companions' messages waiting on you. */
  waiting: number;
  /** Its other counts, quietly: "3 chats running · 4 done in 6 h". */
  detail: string;
  /** "now", "3 min ago", '' when unknown. */
  since: string;
  companions: FleetCompanion[];
}

const DOWN: Record<Exclude<AgentOnline, 'online'>, string> = {
  starting: 'Starting up',
  'not answering': 'Its container runs, but the agent isn’t answering',
  offline: 'Its container is stopped',
};

/** One agent's entry: its lane, its state in a word, why it needs you and what else it is doing. */
export function entryOf(
  a: AgentCard,
  now: NowAgent | undefined,
  companionWaiting: (name: string) => number,
  at = Date.now() / 1000,
): FleetEntry {
  const there = a.state ?? (a.online ? 'online' : 'offline');
  const mine = !!a.host || a.mine === true; // yours only when the hub says so
  const live = there === 'online' && mine ? now : undefined;
  const work = live ? agentState(live) : undefined;
  const companions: FleetCompanion[] = (a.companions ?? []).map((c) => ({
    name: c.name,
    title: c.display,
    app: c.app ?? c.apps[0] ?? '',
    apps: c.apps.map((x) => chatApp(x).name).join(', '),
    live: c.live,
    waiting: companionWaiting(c.name),
    to: `/companions/${c.name}`,
  }));

  const you: string[] = [];
  const bad: string[] = [];
  if (there !== 'online') (there === 'offline' ? bad : you).push(DOWN[there]);
  if (live?.waiting) you.push(`${plural(live.waiting, 'chat')} asking you`);
  for (const c of companions) if (c.waiting) you.push(`${c.title}: ${c.waiting} waiting on you`);
  const failing = live ? Math.max(0, live.failed - live.recovered) : 0;
  if (failing)
    bad.push(`${plural(failing, 'chat')} failed in the last 6 h${live?.recovered ? ` · ${live.recovered} recovered` : ''}`);
  if (there === 'online') for (const c of companions) if (!c.live) bad.push(`${c.title} is offline`);

  const busy = live ? live.running + live.background : 0;
  const detail = [
    busy && `${plural(busy, 'chat')} running`,
    live?.limited && `${plural(live.limited, 'chat')} paused · ${resumesLabel(live.resumesAt, at)}`,
    live?.done && `${live.done} done in 6 h`,
  ]
    .filter(Boolean)
    .join(' · ');

  const state =
    there !== 'online'
      ? { label: ONLINE[there].label, tone: ONLINE[there].tone, live: false }
      : !work
        ? { label: 'Online', tone: 'ok' as const, live: false }
        : work.state === 'done'
          ? { label: 'Idle', tone: 'ok' as const, live: false }
          : work.state === 'someone'
            ? { label: 'Paused', tone: 'idle' as const, live: false }
            : { label: AGENT_STATES[work.state].label, tone: AGENT_STATES[work.state].tone, live: work.state === 'working' };
  const lane: Lane = you.length || bad.length ? 'attention' : busy ? 'working' : live?.limited ? 'paused' : 'idle';
  const reasons = [...you, ...bad];
  return {
    name: a.name,
    title: a.host ? HOST_AGENT : a.name,
    host: !!a.host,
    mine,
    up: there === 'online',
    to: pageOf(a, work?.state),
    lane,
    state,
    ...(reasons.length ? { reason: { tone: bad.length && !you.length ? 'bad' : 'warn', text: reasons.join(' · ') } } : {}),
    waiting: (live?.waiting ?? 0) + companions.reduce((n, c) => n + c.waiting, 0),
    detail,
    since: busy ? 'now' : live?.lastAt ? ago(live.lastAt, at) : '',
    companions,
  };
}

const RANK: Record<Lane, number> = { attention: 0, working: 1, paused: 2, idle: 3 };

/** Every agent's entry, in lanes; inside one, what waits on you before what is broken, the host agent first. */
export function fleetOf(
  agents: readonly AgentCard[],
  nows: readonly NowAgent[],
  companionWaiting: (name: string) => number,
  at = Date.now() / 1000,
): FleetEntry[] {
  const urgency = (e: FleetEntry) => (e.waiting ? 0 : e.reason?.tone === 'warn' ? 1 : 2);
  return agents
    .map((a) =>
      entryOf(
        a,
        nows.find((n) => n.name === a.name),
        companionWaiting,
        at,
      ),
    )
    .toSorted(
      (x, y) =>
        RANK[x.lane] - RANK[y.lane] ||
        urgency(x) - urgency(y) ||
        Number(y.host) - Number(x.host) ||
        Number(y.mine) - Number(x.mine) ||
        x.name.localeCompare(y.name),
    );
}

export interface Summary {
  online: number;
  agents: number;
  /** Chats and companion messages waiting on you, over every agent. */
  you: number;
  /** Agents that need a look for anything else: down, failing, a companion offline. */
  look: number;
}

/** The page's status line: the people's agents up, what waits on you and how many agents need a look. */
export function summaryOf(entries: readonly FleetEntry[]): Summary {
  const people = entries.filter((e) => !e.host);
  return {
    online: people.filter((e) => e.up).length,
    agents: people.length,
    you: entries.reduce((n, e) => n + e.waiting, 0),
    look: entries.filter((e) => e.lane === 'attention' && !e.waiting).length,
  };
}
