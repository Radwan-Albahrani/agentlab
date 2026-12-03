// The sensing pass (src/main.ts pollOnce): which tasks it looks at, and how a slow pass says where its time went.
import { fresh, ROUTE } from './harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { stamp } from '@agentlab/t3db';
import * as machine from '../src/machine.ts';
import * as main from '../src/main.ts';
import * as reviews from '../src/reviews.ts';
import type { Task } from '../src/shapes.ts';
import { newTask } from '../src/state.ts';
import * as tasks from '../src/tasks.ts';

beforeEach(fresh);
afterEach(() => {
  mock.restore();
});

const DAY = 86400;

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
