import { isRunning, runHeld, runLabel, runNote, stepsOf } from '@/features/docket';
import type { IssueCard as DocketCard, WorkingRun } from '@agentlab/core/docket';
import type { NowAgent, NowBoard, RunningChat, WorkingRow } from '@agentlab/core/hub';
import { agentState, chatSince, chatTitle } from '@/shared/utils/agentState';
import { agentName } from '@/shared/utils/hostAgent';
import { plural, span, timeOfDay, upcoming } from '@/shared/utils/format';
import { WATCH_STATE } from '@/shared/utils/watch';

/** One thing going on, for a LiveCard: an issue's run, a watch, a review, or an agent busy with chats. */
export interface Live {
  key: string;
  agent: string;
  /** The agent is the host agent: its own mark, never a hue. */
  host?: boolean;
  title: string;
  step: string;
  waiting: boolean;
  /** It is held until something passes (its step holds still), or stuck (in red). */
  held?: 'paused' | 'stuck';
  /** Only waiting, with nothing running: never pinned over other pages. */
  quiet?: boolean;
  elapsed: string;
  steps?: readonly string[];
  at?: number;
  to: string;
  /** A T3 chat link, when tapping it opens that one chat (through openT3) rather than `to`. */
  open?: string;
}

const agentOf = (c: DocketCard) => (c.assignee?.kind === 'agent' ? c.assignee.agent : c.assigneeName || 'agent');

const elapsedSince = (since: number, now: number) =>
  span(Math.max(0, now - since))
    .split(' ')
    .slice(0, 2)
    .join(' ');

function fromRun({ card: c }: WorkingRun, now: number): Live {
  const held = runHeld(c);
  const steps = stepsOf(c);
  return {
    key: c.id,
    agent: agentOf(c),
    title: `${c.identifier} ${c.title}`,
    step: c.waitsOn === 'you' ? (c.ask?.text ?? 'Waiting on you') : runNote(c, now) || runLabel(c),
    waiting: c.waitsOn === 'you',
    ...(held ? { held, quiet: held === 'paused' } : {}),
    elapsed: elapsedSince(c.ran ?? c.entered, now),
    steps: steps.names,
    at: Math.min(steps.at, steps.names.length - 1),
    to: `/docket/${c.identifier}`,
  };
}

const shortRepo = (repo: string) => repo.slice(repo.indexOf('/') + 1);
const paused = { waiting: false, held: 'paused', quiet: true } as const;
const working = { waiting: false } as const;
const asks = { waiting: true, quiet: true } as const;
const until = (t: number | null, now: number) => (t ? ` until ${upcoming(t, now)}` : '');

type Said = Pick<Live, 'step' | 'waiting' | 'held' | 'quiet'>;

function watchSaid(w: Extract<WorkingRow, { kind: 'watch' }>, now: number): Said {
  switch (w.state) {
    case 'needs_you':
      return { ...asks, step: 'Watch · waits on you' };
    case 'armed':
      return { ...paused, step: 'Watch · waiting for merge' };
    case 'waiting_release':
      return { ...paused, step: 'Watch · waiting for the release' };
    case 'watching':
      return {
        ...paused,
        step: w.next && w.next > now ? `Watch · next check ${timeOfDay(w.next)}` : 'Watch · checking',
      };
    case 'paused_rollback':
      return { ...paused, step: 'Watch · rolled back' };
    default:
      return { ...working, step: `Watch · ${WATCH_STATE[w.state].label.toLowerCase()}` };
  }
}

function reviewSaid(r: Extract<WorkingRow, { kind: 'review' }>, now: number): Said {
  switch (r.status) {
    case 'waiting':
      return { ...asks, step: 'Review · waits on you' };
    case 'queued':
      return { ...paused, step: `Review · ${r.note ? r.note.charAt(0).toLowerCase() + r.note.slice(1) : 'queued'}` };
    case 'paused':
      return { ...paused, step: `Review · paused${until(r.until, now)}` };
    case 'working':
      return { ...working, step: 'Review · reviewing' };
  }
}

function fromRow(row: WorkingRow, now: number): Live {
  const base = { agent: row.agent, elapsed: '' };
  switch (row.kind) {
    case 'watch':
      return {
        ...base,
        ...watchSaid(row, now),
        key: `watch ${row.id}`,
        title: `${shortRepo(row.repo)}#${row.number} ${row.title}`,
        to: `/agents/${row.agent}?watch=${encodeURIComponent(row.id)}#watches`,
      };
    case 'review':
      return {
        ...base,
        ...reviewSaid(row, now),
        key: `review ${row.companion} ${row.repo}#${row.number}`,
        title: `${shortRepo(row.repo)}#${row.number} ${row.title}`,
        to: `/companions/${row.companion}/pulls?pr=${row.number}`,
      };
    case 'build':
      return {
        ...base,
        ...(row.waits ? paused : working),
        key: `build ${row.id}`,
        title: `Build · ${row.name}`,
        step: row.waits ? `Build · ${row.waits}` : 'Building',
        elapsed: elapsedSince(row.since, now),
        to: `/jobs?where=agent:${row.agent}&kind=build-run`, // where it is cancelled
      };
    case 'kit':
      return {
        ...base,
        ...working,
        key: `kit ${row.agent}`,
        title: `QA kit · ${shortRepo(row.repo)}`,
        step: 'Being made',
        elapsed: elapsedSince(row.since, now),
        to: `/agents/${row.agent}/accounts`,
      };
    case 'mention':
      return {
        ...base,
        ...working,
        key: `mention ${row.id}`,
        title: `${row.identifier} ${row.title}`,
        step: row.started ? `${row.companion || row.agent} is answering` : `${row.companion || row.agent} was asked`,
        elapsed: elapsedSince(row.since, now),
        to: `/docket/${row.identifier}`,
      };
    case 'limit':
      return {
        ...base,
        ...paused,
        key: `limit ${row.agent}`,
        title: agentName({ name: row.agent }),
        step: `Paused${until(row.until, now) || ' by a usage limit'} · ${plural(row.chats, 'chat')}`,
        to: `/agents/${row.agent}`,
      };
  }
}

/** An agent's running chats that no run or row shows (a run's chat is titled "<identifier> <title>", the others are
 * named by the hub), and how many it runs besides those. */
export function outsideRuns(a: NowAgent, issues: ReadonlySet<string>, covered: ReadonlySet<string> = new Set()) {
  const own: RunningChat[] = a.chats.filter(
    (c) => !issues.has(c.title.trim().split(' ')[0] ?? '') && !covered.has(c.thread),
  );
  return { own, left: a.running + a.background - (a.chats.length - own.length) };
}

// what needs its owner first (a question, a run stuck in the queue), then what works, then what only waits
const rank = (l: Live) => (l.waiting || l.held === 'stuck' ? 0 : l.held ? 2 : 1);

/** Everything going on, in the order it is shown, each thing once. */
export function liveList(board: NowBoard | undefined, hosts: ReadonlySet<string>, now: number): Live[] {
  const runs = (board?.runs ?? []).filter((r) => isRunning(r.card));
  const issues = new Set([
    ...runs.map((r) => r.card.identifier),
    ...(board?.rows ?? []).flatMap((r) => (r.kind === 'mention' ? [r.identifier] : [])),
  ]);
  const covered = new Set(board?.covered);
  const chats = (board?.agents ?? [])
    .map((a) => ({ a, ...outsideRuns(a, issues, covered) }))
    .filter(({ left }) => left > 0)
    .map(({ a, own, left }): Live => {
      // one chat opens itself and is named; several open the agent's list of them
      const only = own.length === 1 && left === 1 ? own[0] : undefined;
      return {
        key: `agent ${a.name}`,
        agent: a.name,
        title: agentName({ name: a.name, host: hosts.has(a.name) }),
        step: only ? chatTitle(only) : a.waiting > 0 ? agentState(a).step : `${plural(left, 'chat')} running`,
        waiting: a.waiting > 0,
        elapsed: only ? chatSince(only, now) : '',
        to: `/agents/${a.name}`, // its page names what runs, first under Right now
        ...(only?.link ? { open: only.link } : {}),
      };
    });
  return [...runs.map((r) => fromRun(r, now)), ...(board?.rows ?? []).map((r) => fromRow(r, now)), ...chats]
    .toSorted((a, b) => rank(a) - rank(b))
    .map((l) => (hosts.has(l.agent) ? { ...l, host: true } : l));
}
