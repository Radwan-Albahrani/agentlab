import { expect, test } from 'vitest';
import type { IssueCard } from '@agentlab/core/docket';
import type { NowAgent, NowBoard, RunningChat, WorkingRow } from '@agentlab/core/hub';
import { liveList, outsideRuns } from '@/features/overview/utils/live';

const chat = (title: string): RunningChat => ({
  thread: title,
  title,
  since: 0,
  waiting: false,
  background: false,
  link: '',
});
const agent = (chats: RunningChat[], running = chats.length, background = 0) =>
  ({ name: 'netzero', chats, running, background, waiting: 0 }) as unknown as NowAgent;

test("bug 10: a Docket run's chat is left to its issue's card, so the agent shows only what else runs", () => {
  const run = chat('ENG-6250 Agents docs refactor');
  expect(outsideRuns(agent([run]), new Set(['ENG-6250']))).toEqual({ own: [], left: 0 });
  const other = chat('Fix the login redirect');
  expect(outsideRuns(agent([run, other]), new Set(['ENG-6250']))).toEqual({ own: [other], left: 1 });
  expect(outsideRuns(agent([run], 1, 1), new Set(['ENG-6250']))).toEqual({ own: [], left: 1 });
  expect(outsideRuns(agent([run]), new Set())).toEqual({ own: [run], left: 1 });
});

const card = (id: string, over: Partial<IssueCard> = {}) =>
  ({
    id,
    identifier: id,
    title: 'Retry webhooks',
    stage: 'working',
    note: '',
    wait: null,
    waitsOn: '',
    halt: null,
    ask: null,
    pr: null,
    assignee: { kind: 'agent', agent: 'netzero' },
    assigneeName: 'netzero',
    ran: 0,
    entered: 0,
    ...over,
  }) as unknown as IssueCard;

const watch = (state: Extract<WorkingRow, { kind: 'watch' }>['state']): WorkingRow => ({
  kind: 'watch',
  agent: 'netzero',
  id: 'w1',
  repo: 'acme/app',
  number: 12,
  title: 'Faster board',
  state,
  next: null,
});

const board = (over: Partial<NowBoard>): NowBoard => ({ agents: [], runs: [], rows: [], covered: [], ...over });
const shown = (b: NowBoard) => liveList(b, new Set(), 1000).map((l) => [l.title, l.step, l.to]);

test("runs of every board show, and a row's chat is not counted again as the agent's", () => {
  const b = board({
    runs: [
      { run: 'r1', card: card('ENG-1') },
      { run: 'r2', card: card('OPS-4') },
    ],
    rows: [watch('waiting_release')],
    agents: [agent([chat('watch chat'), chat('ENG-1 Retry webhooks')])],
    covered: ['watch chat'],
  });
  expect(shown(b)).toEqual([
    ['ENG-1 Retry webhooks', 'Working', '/docket/ENG-1'],
    ['OPS-4 Retry webhooks', 'Working', '/docket/OPS-4'],
    ['app#12 Faster board', 'Watch · waiting for the release', '/agents/netzero?watch=w1#watches'],
  ]);
});

test('what waits on the person comes first, and what only waits is never pinned', () => {
  const b = board({
    runs: [{ run: 'r1', card: card('ENG-1') }],
    rows: [
      watch('needs_you'),
      { kind: 'limit', agent: 'netzero', chats: 2, until: null },
      { kind: 'kit', agent: 'netzero', repo: 'acme/app', since: 0 },
    ],
  });
  const list = liveList(b, new Set(), 1000);
  expect(list.map((l) => l.step)).toEqual([
    'Watch · waits on you',
    'Working',
    'Being made',
    'Paused by a usage limit · 2 chats',
  ]);
  expect(list.filter((l) => !l.quiet).map((l) => l.title)).toEqual(['ENG-1 Retry webhooks', 'QA kit · app']);
});
