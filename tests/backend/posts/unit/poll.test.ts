// The sensing pass (src/main.ts pollOnce): which tasks it looks at, and how a slow pass says where its time went.
import { fresh, ROUTE } from '../../support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { readKey } from '@agentlab/core/bridge';
import { stamp } from '@agentlab/t3/db';
import * as machine from '#backend/src/companion/machine.ts';
import * as main from '#backend/src/entry/companion.ts';
import { reviewing as reviews } from '#backend/src/features/reviews/index.ts';
import type { Task } from '#backend/src/companion/shapes.ts';
import { newTask, state } from '#backend/src/companion/state.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import * as tasks from '#backend/src/companion/tasks.ts';
import { aSnapshot } from '../../support/companion/helpers-tasks.ts';

beforeEach(fresh);
afterEach(() => {
  mock.restore();
  t3.useFetch(undefined);
});

const DAY = 86400;
const LOOP_BUDGET_MS = 250; // the longest the event loop may wait during a pass (Slack's pong timeout is 15 s)

function aTask(ts: string, start: number, ended = 0, running = false): Task {
  const t = newTask('C9', ts, `T${ts}`, 'Check', 'x', ts, null, ROUTE, { party: machine.partyOf() });
  machine.beginTurn(t, 'owner', 'thread');
  if (!running) machine.endTurn(t, 'answered');
  t.start = stamp(start);
  t.ended = ended ? stamp(ended) : '';
  return t;
}

test('old finished tasks are left out of each pass', async () => {
  const now = Date.now() / 1000;
  aTask('1.1', now - 10 * DAY, now - 10 * DAY); // long done
  aTask('2.1', now - 10 * DAY, now - DAY); // old, but its last turn ended yesterday
  aTask('3.1', now - DAY); // done, started yesterday: T3 may run it again
  aTask('4.1', now - 30 * DAY, 0, true); // an old task with a new turn
  const ticked: string[] = [];
  spyOn(tasks, 'tick').mockImplementation((t) => {
    ticked.push(t.thread_ts);
    return Promise.resolve();
  });
  const p = await main.pollOnce();
  expect(ticked).toEqual(['2.1', '3.1', '4.1']);
  expect(p.tasks).toBe(3);
});

test('a pass over many running tasks reads their chats in one call and never blocks the loop long', async () => {
  const now = Date.now() / 1000;
  for (let i = 1; i <= 300; i++) aTask(`${i}.1`, now, 0, true);
  const reads: [string, string][][] = [];
  const agent = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.pathname !== '/api/t3/read') return Promise.resolve(Response.json({ ok: true }));
    const { chats } = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { chats: [string, string][] };
    reads.push(chats);
    const snapshots = Object.fromEntries(
      chats.map(([thread, since]) => [readKey(thread, since), { ...aSnapshot(null), running: true }]),
    );
    return Promise.resolve(Response.json({ snapshots, open: chats.map(([thread]) => thread) }));
  };
  t3.useFetch(agent as typeof fetch);
  let worst = 0;
  let last = performance.now();
  const beat = setInterval(() => {
    worst = Math.max(worst, performance.now() - last);
    last = performance.now();
  }, 5);
  const p = await main.pollOnce();
  clearInterval(beat);
  expect(p.tasks).toBe(300);
  expect(reads).toHaveLength(1); // every chat was read in the pass's one call...
  expect(reads[0]).toHaveLength(300);
  expect(Object.values(state.tasks).every((t) => t.line)).toBe(true); // ...and each tick saw it running
  expect(worst).toBeLessThan(LOOP_BUDGET_MS);
}, 30_000); // 300 chats take a while on a busy host: the loop's budget is what counts

test('a slow pass says which step took its time', async () => {
  const now = Date.now() / 1000;
  aTask('1.1', now, 0, true);
  aTask('2.1', now, 0, true);
  spyOn(reviews, 'tick').mockImplementation(() => Bun.sleep(300));
  spyOn(tasks, 'tick').mockImplementation((t) => Bun.sleep(t.thread_ts === '2.1' ? 200 : 0));
  const said = (await main.pollOnce()).summary();
  expect(said.startsWith('reviews 0.3 s, ')).toBe(true);
  expect(said).toContain('tasks 0.2 s (slowest C9:2.1: 0.2 s)');
});
