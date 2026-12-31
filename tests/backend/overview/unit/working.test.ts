// Home's "Working now" beyond the chats, and what finished while away: the viewer's own only.
import { beforeEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { IssueCard } from '@agentlab/core/docket';
import { NowBoard } from '@agentlab/core/hub';
import { watchOver } from '@agentlab/core/watch';
import { activity, now } from '#backend/src/features/overview/index.ts';
import { pulls } from '#backend/src/features/reviews/index.ts';
import { emptyCompanionDb } from '#tests/backend/support/hub/companion-db.ts';
import { COMPANION } from '#tests/backend/support/hub/fixtures.ts';
import { proved, testHub, viewAs, type TestHub } from '#tests/backend/support/hub/harness.ts';

const ADMIN = 'admin@example.com';
const SARA = 'sara@example.com';
const WHO = proved(ADMIN)['x-agentlab-user'] ?? '';

let t: TestHub;
beforeEach(() => {
  t = testHub();
});

const board = async (email: string) => NowBoard.parse(await now(viewAs(t, email)));

const card = (identifier: string, over: Partial<IssueCard> = {}): IssueCard => ({
  id: identifier,
  board: 'b1',
  identifier,
  number: 1,
  title: 'Retry webhooks',
  status: 's1',
  position: 1,
  priority: 0,
  labels: [],
  project: '',
  assignee: { kind: 'agent', agent: 'admin' },
  assigneeName: 'admin',
  linearAssignee: null,
  mine: true,
  estimate: null,
  due: '',
  parent: '',
  children: [0, 0],
  comments: 0,
  blocked: false,
  waitingOn: [],
  closed: false,
  duplicateOf: '',
  cycle: null,
  milestone: null,
  links: 0,
  creator: { kind: 'person', email: ADMIN },
  stage: 'working',
  halt: null,
  resume: '',
  ask: null,
  pr: null,
  note: '',
  noPr: false,
  doneWhen: [],
  result: '',
  wait: null,
  picked: '',
  ran: 1,
  waitsOn: '',
  watcher: '',
  chat: '',
  linear: { key: '', url: '', synced: '' },
  archived: false,
  created: 1,
  updated: 1,
  entered: 1,
  ...over,
});

const watchRows = (b: NowBoard) => b.rows.flatMap((r) => (r.kind === 'watch' ? [r.id] : []));

describe('working now', () => {
  test('a watch at work is a row and its chats are covered; one that is over or waits on them is not', async () => {
    const b = await board(ADMIN);
    const open = (t.up.watches['admin'] ?? []).filter((w) => !watchOver(w.state) && w.state !== 'needs_you');
    expect(watchRows(b)).toEqual(open.map((w) => w.id));
    expect(b.covered).toContain(String(open.find((w) => w.thread)?.thread));
  });

  test('a watch whose fix runs shows as that run alone', async () => {
    t.up.docketWorking[WHO] = { runs: [{ run: 'fix-t3', card: card('AG-1') }] };
    const b = await board(ADMIN);
    expect(b.runs.map((r) => r.card.identifier)).toEqual(['AG-1']);
    expect(watchRows(b)).not.toContain('w-busy');
    expect(watchRows(b)).toContain('w-hit');
  });

  test('a QA kit being made and a mention being answered', async () => {
    t.up.kits['admin'] = { repo: 'acme/app', thread: 'kit-thread', since: 5, link: '' };
    t.up.docketWorking[WHO] = {
      mentions: [
        {
          id: 'm1',
          identifier: 'ENG-2',
          title: 'Faster search',
          agent: 'admin',
          companion: 'scout',
          thread: 'mention-thread',
          started: true,
          asked: 9,
        },
      ],
    };
    const b = await board(ADMIN);
    expect(b.rows.find((r) => r.kind === 'kit')).toEqual({ kind: 'kit', agent: 'admin', repo: 'acme/app', since: 5 });
    expect(b.rows.find((r) => r.kind === 'mention')).toMatchObject({ identifier: 'ENG-2', since: 9 });
    expect(b.covered).toContain('kit-thread');
    expect(b.covered).toContain('mention-thread');
  });

  test('a review queued or running is a row, unless its pull request’s run shows it', async () => {
    const made = emptyCompanionDb(join(t.env.companions, COMPANION, 'companion.db'));
    const pull = { repo: 'acme/app', updated: '', title: 'Add search' };
    made.db
      .insert(pulls)
      .values([
        { ...pull, id: 'acme/app#7', number: 7, review: JSON.stringify({ status: 'working' }) },
        { ...pull, id: 'acme/app#8', number: 8, review: JSON.stringify({ status: 'done' }) },
        { ...pull, id: 'acme/app#9', number: 9, review: JSON.stringify({ status: 'paused', resumes_at: 99 }) },
      ])
      .run();
    made.close();
    // beside the example data's own
    const numbers = (b: NowBoard) =>
      b.rows.flatMap((r) => (r.kind === 'review' && r.repo === 'acme/app' ? [r.number] : [])).toSorted((x, y) => x - y);
    expect(numbers(await board(ADMIN))).toEqual([7, 9]);
    t.up.docketWorking[WHO] = {
      runs: [{ run: 'r', card: card('AG-2', { pr: { repo: 'acme/app', number: 7, url: '' } }) }],
    };
    t.hub.docket.changed(false);
    expect(numbers(await board(ADMIN))).toEqual([9]);
  });

  test('a build run under way is a row of its owner’s alone, with what it waits for', async () => {
    const run = (id: string, state: 'active' | 'completed', progress: Record<string, unknown> | null) => ({
      queue: 'host-builds',
      id,
      name: 'build-run',
      title: 'Build app',
      state,
      attempt: 1,
      attempts: 10,
      nextTryAt: null,
      failedReason: null,
      progress,
      createdAt: 7,
      finishedAt: null,
    });
    t.up.hostJobs = [
      run('sara~app~1', 'active', null),
      run('sara~docs~2', 'active', { waits: 'waits for room' }),
      run('sara~old~3', 'completed', null),
    ];
    const builds = (b: NowBoard) => b.rows.filter((r) => r.kind === 'build').map((r) => [r.name, r.waits, r.since]);
    expect(builds(await board(SARA))).toEqual([
      ['app', '', 7],
      ['docs', 'waits for room', 7],
    ]);
    expect(builds(await board(ADMIN))).toEqual([]);
  });

  test('nobody else is sent an agent’s rows, an admin included', async () => {
    t.up.kits['sara'] = { repo: 'acme/secret', thread: '', since: 5, link: '' };
    expect(JSON.stringify(await board(ADMIN))).not.toContain('acme/secret');
    const hers = await board(SARA);
    expect(hers.rows.map((r) => r.agent)).toEqual(hers.rows.map(() => 'sara'));
    expect(watchRows(hers)).toEqual([]);
    expect(JSON.stringify(hers)).toContain('acme/secret');
  });
});

describe('what finished while away', () => {
  const feed = async (email: string) =>
    (await activity(viewAs(t, email), 'agents', 0)) as {
      events: { kind: string; title: string; detail?: string; href?: string }[];
      counts: Record<string, number>;
    };

  test('runs and watches that ended are on the feed, for a person with no companion too', async () => {
    t.up.docketEnded[proved(SARA)['x-agentlab-user'] ?? ''] = {
      runs: [{ identifier: 'ENG-3', title: 'Cache it', agent: 'sara', stage: 'merged', at: 10 }],
    };
    const done = (t.up.watches['admin'] ?? []).find((w) => w.state === 'done');
    t.up.watches['sara'] = done ? [done] : [];
    const got = await feed(SARA);
    expect(got.events.find((e) => e.kind === 'merged')).toMatchObject({
      title: 'ENG-3 Cache it',
      href: '/docket/ENG-3',
    });
    expect(got.events.find((e) => e.kind === 'watch')?.title).toContain(`#${done?.number}`);
  });
});
