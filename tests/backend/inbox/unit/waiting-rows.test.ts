// A companion task that waits on the owner, or failed: its row's words, where it is decided and how old it is.
import { expect, test } from 'bun:test';
import { WAITING_KINDS } from '@agentlab/core/companion-model';
import { needs } from '#backend/src/features/inbox/index.ts';
import { WAITS } from '#backend/src/features/inbox/utils/needs.ts';
import type { Companion } from '#backend/src/features/companions/index.ts';
import { testHub, viewAs } from '#tests/backend/support/hub/harness.ts';

const HOUR = 3_600_000;
const started = new Date(Date.now() - 72 * HOUR).toISOString();
const ended = new Date(Date.now() - HOUR).toISOString();

async function rows(task: Record<string, unknown>, t = testHub()) {
  const comp = {
    name: 'scout',
    app: 'slack',
    app_name: 'Slack',
    apps: [],
    profile: 'builder',
    display: 'Scout',
    url: '/companions/scout',
    heartbeat: { people: [] },
    state: 'live',
    tasks: [{ id: 't1', title: 'Say hello', kind: 'task', requester: '', slack: '', started, ended: '', ...task }],
    decisions: [],
    asks: 0,
  } as unknown as Companion;
  const found = needs(viewAs(t).ctx, {
    summaries: new Map(),
    comps: [comp],
    chats: new Map(),
    snapshot: await t.hub.host.snapshot(),
    docket: null,
    failed: { agents: new Map(), host: [], asks: [], companions: [] },
    phone: null,
    watches: new Map(),
  });
  const row = found.find((n) => n.title.endsWith(': Say hello'));
  if (!row) throw new Error('no row');
  return row;
}

// a sign-in wait is a paused task, which reads as stalled; the others are held on the owner
const waits = (waiting: string) =>
  waiting === 'signin'
    ? { needs_you: true, status: 'paused', waiting, view: { phase: 'stalled' } }
    : { needs_you: true, status: 'waiting', waiting, view: { phase: 'held' } };

test('every waiting kind has its own words, and only what the page decides says Decide here', async () => {
  const got: Record<string, [string, string[]]> = {};
  const t = testHub();
  for (const kind of WAITING_KINDS) {
    const row = await rows(waits(kind), t);
    got[kind] = [row.title.replace(': Say hello', ''), row.actions.map((a) => a.label)];
    expect(row.title).toStartWith(WAITS[kind].label);
  }
  expect(got).toEqual({
    approval: ['Approve a change', ['Decide here']],
    send: ['Send the reply', ['Decide here']],
    post: ['Approve a post', ['Decide here']],
    login: ['Send a login', ['Decide here']],
    answer: ['Answer a question', []],
    signin: ['Sign in again', ['Sign in']],
  });
});

test('a failed task is as old as its end, one that waits as old as its start', async () => {
  const failed = await rows({ needs_you: true, status: 'failed', waiting: '', ended, view: { phase: 'failed' } });
  expect(failed.since).toBe(Date.parse(ended));
  expect((await rows(waits('post'))).since).toBe(Date.parse(started));
});
