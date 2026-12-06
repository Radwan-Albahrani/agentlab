// The Agents page in words: each agent's status and what it is doing in a line, its companions' chips, and the page's
// summary. Pure: the screen draws what these return.
import type { AgentCard, AgentDocket, NowAgent, RunNow } from '../api/types';
import { ONLINE } from './agentState';
import { stageLabel } from './docket';
import { ago, monthDayOf, plural, span, timeOfDay, weekdayOf } from './format';

export type LineTone = 'warn' | 'bad' | undefined;

/** What an agent is doing, in a line: `before`, then an identifier (shown as code), then the words. */
export interface Line {
  before?: string;
  id?: string;
  text: string;
  tone?: LineTone;
}

export interface Shown {
  label: string;
  tone: 'ok' | 'warn' | 'bad' | 'info' | 'idle';
  live?: boolean;
}

/** A Docket ask by its kind, as the line before its text says it. */
export const ASK_LABEL: Record<NonNullable<RunNow['ask']>['kind'], string> = {
  plan: 'Plan to approve',
  merge: 'Ready to merge',
  start: 'Start',
  stop: 'Stop',
  question: 'Question',
  stalled: 'Gone quiet',
};

/** What a Docket ask is about, in a line: a question in its own words; a plan, a merge or a start by its issue. */
export function askTitle(r: RunNow): string {
  const own = r.ask && ['question', 'stalled', 'stop'].includes(r.ask.kind) ? r.ask.text.split('\n')[0]?.trim() : '';
  return own || r.title;
}

const asks = (d: AgentDocket | null | undefined) => (d?.runs ?? []).filter((r) => r.ask);

/** How many things wait on you at one of your agents: its chats asking, its Docket asks, its companions' waiting. */
export function waitingOf(card: AgentCard, now: NowAgent | undefined): number {
  const companions = (card.companions ?? []).reduce((n, c) => n + (c.waiting ?? 0), 0);
  return (now?.waiting ?? 0) + asks(now?.docket).length + companions;
}

const failing = (now: NowAgent) => now.failed > now.recovered;
const running = (now: NowAgent) => now.running + now.background + (now.docket?.runs.filter((r) => r.stage).length ?? 0);

/** "Paused until 7:40 PM", or until the limit resets when it does not say. */
export const pausedUntil = (at: number | null) => (at ? `Paused until ${timeOfDay(at)}` : 'Paused until the limit resets');

/** Whether an agent is there at all, the same word on every screen. */
export const onlineOf = (card: AgentCard): Shown => ONLINE[card.state ?? (card.online ? 'online' : 'offline')];

/** The status at a row's end: up or down for someone else's agent; for yours, what it is doing. */
export function statusOf(card: AgentCard, now: NowAgent | undefined): Shown {
  if (!card.online || card.mine !== true) return onlineOf(card); // someone else's: up or down, nothing more
  if (!now) return { label: 'Idle', tone: 'ok' };
  if (waitingOf(card, now)) return { label: 'Needs you', tone: 'warn' };
  if (running(now)) return { label: 'Working', tone: 'info', live: true };
  if (failing(now)) return { label: 'Stuck', tone: 'bad' };
  if (now.limited) return { label: 'Paused', tone: 'idle' };
  return { label: 'Idle', tone: 'ok' };
}

/** "since 14 min": how long a down agent has been down, when the hub saw it answer last. */
export const downFor = (card: AgentCard, at: number) => (card.since ? `since ${span(at - card.since)}` : '');

/** The line under one of your agents' names: what waits on you first, then what holds it, then what it does. */
export function lineOf(card: AgentCard, now: NowAgent | undefined, at: number): Line {
  if (!card.online) return { text: card.since ? `Last answered ${ago(card.since, at)}` : 'Its chats wait until it’s back' };
  if (!now) return { text: 'Nothing running' };
  const ask = asks(now.docket)[0];
  if (ask?.ask) return { text: `${ASK_LABEL[ask.ask.kind]}: ${askTitle(ask)}`, tone: 'warn' };
  if (now.waiting) return { text: `${plural(now.waiting, 'chat')} asking you`, tone: 'warn' };
  const run = now.docket?.runs.find((r) => r.stage);
  if (run) return { id: run.identifier, text: run.note || stageLabel(run.stage) };
  const chats = now.running + now.background;
  if (chats) return { text: `${plural(chats, 'chat')} running` };
  if (failing(now)) return { text: `${plural(now.failed - now.recovered, 'chat')} failed in the last 6 h`, tone: 'bad' };
  if (now.limited) return { text: pausedUntil(now.resumesAt) };
  const done = now.docket?.done[0];
  if (done) return { before: 'Finished', id: done.identifier, text: ago(done.at / 1000, at) };
  if (now.done) return { text: `${plural(now.done, 'chat')} done in the last 6 h` };
  return { text: 'Nothing running' };
}

/** A companion's chip: its name, and what it needs of you in words when it does. */
export function chipOf(c: NonNullable<AgentCard['companions']>[number]): { note: string; tone: LineTone } {
  if (c.waiting) return { note: `${c.waiting} for you`, tone: 'warn' };
  if (c.state === 'disconnected' || c.state === 'offline') return { note: c.state, tone: 'bad' };
  return { note: '', tone: undefined };
}

/** The page's line under its title: what needs you, what is paused or stuck, who is down; else that all is well. */
export function summaryOf(cards: AgentCard[], nows: NowAgent[]): { text: string; tone: 'ok' | 'warn' | 'bad' } {
  const nowOf = (name: string) => nows.find((n) => n.name === name);
  const mine = cards.filter((c) => c.mine === true && c.online);
  const need = mine.reduce((n, c) => n + waitingOf(c, nowOf(c.name)), 0);
  const parts: string[] = [];
  if (need) parts.push(`${need} need${need === 1 ? 's' : ''} you`);
  const paused = mine.filter((c) => statusOf(c, nowOf(c.name)).label === 'Paused');
  const [one] = paused;
  if (paused.length === 1 && one) parts.push(`${one.name} p${pausedUntil(nowOf(one.name)?.resumesAt ?? null).slice(1)}`);
  else if (paused.length) parts.push(`${paused.length} paused`);
  const stuck = mine.filter((c) => statusOf(c, nowOf(c.name)).label === 'Stuck').length;
  if (stuck) parts.push(`${stuck} stuck`);
  for (const state of ['starting', 'not answering', 'offline'] as const) {
    const n = cards.filter((c) => !c.online && (c.state ?? 'offline') === state).length;
    if (n) parts.push(`${n} ${state}`);
  }
  if (!parts.length) return { text: 'Everything’s up', tone: 'ok' };
  return { text: parts.join(' · '), tone: stuck || cards.some((c) => c.state === 'offline') ? 'bad' : 'warn' };
}

/** "since 2:05 PM" today, "since Tuesday" this week, else "since Dec 1": how long it has been up. */
export function upSince(t: number, now: number): string {
  const d = new Date(t * 1000);
  if (now - t < 86_400 && d.getDate() === new Date(now * 1000).getDate()) return `since ${timeOfDay(t)}`;
  if (now - t < 6 * 86_400) return `since ${weekdayOf(t)}`;
  return `since ${monthDayOf(t)}`;
}

/** The agent the page opens on a desktop: the one asked for, else the one that needs you, else one working. */
export function pick(cards: AgentCard[], nows: NowAgent[], asked: string | null): AgentCard | undefined {
  const mine = cards.filter((c) => c.mine === true || c.host);
  const found = mine.find((c) => c.name === asked);
  if (found) return found;
  const nowOf = (name: string) => nows.find((n) => n.name === name);
  const by = (label: string) => mine.find((c) => !c.host && statusOf(c, nowOf(c.name)).label === label);
  return by('Needs you') ?? by('Working') ?? mine.find((c) => !c.host) ?? mine[0];
}
