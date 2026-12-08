// Writes what the hub shows (@agentlab/platform/companion's tables): heartbeat, each chat app's connection, task cards
// (what changed with more than their task; a task's own change writes its card with it, state.save), polls,
// decisions, open pull requests. (A case's thread lines are the mirror's, written as they change.)
import type { CardRow, ChannelData, DecisionRow, PollRow, PullRow, TaskStatus } from '@agentlab/platform/companion';
import type { ChannelState, Phase } from '@agentlab/core/companion-model';
import * as chat from './chat/index.ts';
import { ALL_MODES, COMP, isOwner, mode } from './config.ts';
import * as decisions from './decisions.ts';
import { TasksRepository } from './features/tasks/index.ts';
import { CHANNEL, POLL } from './fsm.ts';
import * as ledger from './ledger.ts';
import * as machine from './machine.ts';
import { mirror } from './features/cases/index.ts';
import { polls } from './features/posts/index.ts';
import * as reviews from './reviews.ts';
import { useService } from './runtime.ts';
import type { Task } from './shapes.ts';
import { reviewOf, showWith, state, writeCards } from './state.ts';
import * as t3 from './t3.ts';

export const DOWN_AFTER = 60; // seconds an app may take to connect before it counts as down
const EVERY = 5; // seconds between beats

let last = 0;
let writing: Promise<void> = Promise.resolve(); // one publish at a time; the next waits for it
let lastMode: string | null = null;
let lastDecisions = ''; // the decisions as last written
const channelRows = new Map<string, ChannelData>(); // each app's connection as the last beat left it

// The hub's coarse status of each phase (machine's PHASES).
export const STATUS: Readonly<Record<Phase, TaskStatus>> = {
  working: 'working',
  waiting_owner: 'waiting',
  waiting_answer: 'waiting',
  paused: 'paused',
  answered: 'done',
  nothing_to_do: 'done',
  stopped: 'stopped',
  failed: 'failed',
};

// The task card's word for each decision a ledger item can be (the hub reads these words).
export const WAITING: Readonly<Record<string, string>> = {
  approval: 'approval',
  login: 'login',
  edit: 'post',
  post: 'post',
  reply: 'send',
};

// Forget the last beat's time and connections (a test's fresh start). Exported for tests.
export function reset(): void {
  last = 0;
  lastMode = null;
  lastDecisions = '';
  channelRows.clear();
}

// What the owner is asked for: the first item waiting on them, else an answer to the agent's question.
function waiting(t: Task): string {
  const first = ledger.pending(t)[0];
  if (first) {
    const kind = decisions.kindOf(first);
    return kind ? (WAITING[kind] ?? '') : '';
  }
  return t.phase === 'waiting_answer' ? 'answer' : '';
}

// A person's name and a message's link in their app; a row of an app not attached any more shows the bare id, no link.
function nameOf(uid: string): string {
  return chat.attached(uid) ? chat.name(uid) : uid;
}

function linkOf(channel: string, ts: string): string {
  return chat.attached(channel) ? chat.link(channel, ts) : '';
}

export function card(k: string, t: Task): CardRow {
  const phase = t.phase ?? machine.phaseOf(t);
  const poll = state.polls[t.poll ?? ''];
  const pollOpen = Boolean(poll && POLL.is(poll.state, 'open'));
  let status = STATUS[phase];
  if (status === 'done' && pollOpen) status = 'working';
  const closed = (t.closed ?? '').replace(/:[a-z_]+:\s*/g, '');
  const signin = phase === 'paused' && machine.paused(t)?.why === 'signin';
  let outcome = closed || machine.outcome(t).replaceAll('_', ' ');
  if (phase === 'paused') {
    const why = machine.paused(t)?.why;
    outcome = signin
      ? 'Waiting for you to sign in again'
      : why === 'slot'
        ? 'Waiting for a free slot'
        : 'Paused for the usage limit';
  }
  const p = machine.party(t);
  const a = t.audit;
  const by = a?.by ?? '';
  const askedBy = reviewOf(t).asked_by ?? [];
  const requester = askedBy.length
    ? askedBy.map((u) => nameOf(u)).join(', ')
    : p.kind !== 'owner'
      ? nameOf(p.user)
      : '';
  const c = t.case;
  const pause = machine.paused(t);
  const resumes = phase === 'paused' ? pause?.resumes_at : null;
  const [copiedN, copiedTotal] = t.mirror ? mirror.progress(t) : [null, null];
  const clear = t.mirror?.clearing;
  const ended = t.ended ? Date.parse(t.ended) : Number.NaN;
  return {
    id: k,
    title: t.headline || t.title || '', // a case's own title once written, else the ask's start
    kind: p.kind === 'errand' ? 'errand' : Object.keys(reviewOf(t)).length ? 'review' : 'task',
    requester,
    status,
    waiting: status === 'waiting' ? waiting(t) : signin ? 'signin' : '', // paused: 'signin' waits for the owner too
    outcome: poll && pollOpen ? polls.summary(poll) : outcome,
    party: p.kind,
    phase,
    threadId: t.thread || '',
    chatLink: linkOf(t.channel || '', t.thread_ts || ''),
    source: t.source ?? '',
    caseLink: c ? linkOf(c.private.ch, c.private.ts) : '', // where the owner steers it
    project: t.route.project,
    routeBy: t.route.by,
    routeWhy: t.route.why,
    startedBy: by && !isOwner(by) ? nameOf(by) : '',
    via: a?.via ?? '',
    approvedBy: a?.approved_by ? nameOf(a.approved_by) : '',
    summary: t.summary?.text ?? '',
    copiedN,
    copiedTotal,
    clearingN: clear ? clear.done : null,
    clearingTotal: clear ? clear.total : null,
    resumesAtMs: resumes ? Math.round(resumes * 1000) : null,
    createdMs: Date.parse(t.start) || 0,
    endedMs: Number.isFinite(ended) ? ended : null,
  };
}

// The 1.5 s pass's publish: at most every EVERY seconds.
export async function tick(): Promise<void> {
  if (Date.now() / 1000 - last < EVERY) return;
  await now();
}

// Publish now instead of on the next beat.
export async function now(): Promise<void> {
  last = Date.now() / 1000;
  const next = writing.then(publish);
  writing = next.catch(() => {});
  await next;
}

// The heartbeat first, on its own (its mtime is the container's healthcheck, so a row that fails to build never stops
// it); then the rows, gathered and written with no await between (so no other work changes them halfway).
async function publish(): Promise<void> {
  await heartbeat();
  COMP.channels(channels(Date.now() / 1000));
  const [cards, pollCards, decisionRows, pulls] = gather();
  writeCards(cards);
  COMP.polls(pollCards);
  const decided = JSON.stringify(decisionRows);
  if (decided !== lastDecisions) {
    useService(TasksRepository, (r) => r.decisions(decisionRows));
    lastDecisions = decided;
  }
  COMP.pulls(pulls);
}

async function heartbeat(): Promise<void> {
  const m = mode();
  if (lastMode && m !== lastMode) {
    const label = ALL_MODES.find((o) => o.value === m)?.label ?? m;
    COMP.event('settings', `Mode is now ${label}`, { detail: `${lastMode} -> ${m}` });
  }
  lastMode = m;
  const agentUp = await t3.agentUp(); // the hub shows whether it reaches the agent's T3 ('agent' is its name)
  COMP.heartbeat({
    connected: chat.connected(),
    app: chat.home(),
    apps: [...chat.KEYS],
    connections: chat.connections(),
    mode: m,
    workspace: chat.workspace(),
    channels: chat.channels(),
    people: chat.colleagues(),
    github: reviews.heartbeat(),
    agent_up: agentUp,
  });
}

// Each channel's connection, moved through CHANNEL from where it stood on the last beat. Exported for tests.
export function channels(at: number): ChannelData[] {
  const apps = chat.KEYS.filter((k) => chat.transportOf(k));
  for (const app of apps) {
    const start: ChannelState = chat.PAUSED.has(app) ? 'paused' : 'connecting';
    const row = channelRows.get(app) ?? { app, state: start, detail: '', since: at, link: '', features: [] };
    const [want, detail] = channelState(app, row, at);
    row.detail = detail;
    if (want !== row.state) {
      // a lost connection comes back through connecting (CHANNEL): a later beat moves it on
      const step = CHANNEL.can(row.state, want) ? want : 'connecting';
      row.state = CHANNEL.to(row.state, step);
      row.since = at;
    }
    row.link = chat.workspace(app);
    row.features = chat.features(app);
    channelRows.set(app, row);
  }
  return apps.map((a) => channelRows.get(a)).filter((r) => r !== undefined);
}

// Where an app stands now, and why ('' when all is well).
function channelState(app: string, old: ChannelData, at: number): [ChannelState, string] {
  if (chat.PAUSED.has(app)) return ['paused', ''];
  if (chat.connected(app)) return chat.paired(app) ? ['live', ''] : ['pairing', chat.pairingDetail(app)];
  const why = chat.connectionError(app);
  const wasUp = old.state === 'live' || old.state === 'pairing' || old.state === 'down';
  return [wasUp || at - old.since > DOWN_AFTER ? 'down' : 'connecting', why];
}

// Every row the hub shows (task cards, ledger items, polls, decisions, pull requests); the newest 300 cards.
function gather(): [CardRow[], PollRow[], DecisionRow[], PullRow[]] {
  const cards = Object.entries(state.tasks).map(([k, t]) => card(k, t));
  const pollCards = Object.values(state.polls)
    .filter((p) => chat.attached(p.channel)) // its votes and voters live in its app
    .map((p) => polls.card(p));
  return [cards, pollCards, decisions.rows(), reviews.rows(card)];
}

showWith(card);
