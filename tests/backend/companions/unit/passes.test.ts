// The companion's two passes (features/companions/utils/pass.ts): the reviews' pass never holds up the tasks' pass, so
// an answer leaves while the reviews are still being looked at.
import { fresh, ROUTE } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { claim } from '#backend/src/core/utils/claim.ts';
import { unwaited } from '#backend/src/core/utils/unwaited.ts';
import { sensing } from '#backend/src/features/companions/index.ts';
import { outbox } from '#backend/src/features/outbox/index.ts';
import { reviewing as reviews } from '#backend/src/features/reviews/index.ts';
import { keyOf, machine, newTask, tasking as tasks, type Task } from '#backend/src/features/tasks/index.ts';

beforeEach(fresh);
afterEach(() => {
  mock.restore();
});

function aTask(ts: string): Task {
  const t = newTask('C9', ts, `T${ts}`, 'Check', 'x', ts, null, ROUTE, { party: machine.partyOf() });
  machine.beginTurn(t, 'owner', 'thread');
  return t;
}

// the passes' task steps, saying what ran
function watched(ran: string[]): void {
  spyOn(outbox, 'tick').mockImplementation((t) => {
    ran.push(`outbox ${t.thread_ts}`);
    return Promise.resolve();
  });
  spyOn(tasks, 'tick').mockImplementation((t) => {
    ran.push(`tick ${t.thread_ts}`);
    return Promise.resolve();
  });
}

// lets everything already under way go as far as it can
const drained = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

test('the tasks pass goes on while a reviews pass is held up, and no pass runs twice at once', async () => {
  aTask('1.1');
  const ran: string[] = [];
  watched(ran);
  const held = Promise.withResolvers<undefined>();
  let started = 0;
  let at = 0;
  let most = 0;
  spyOn(reviews, 'tick').mockImplementation(async () => {
    started += 1;
    most = Math.max(most, ++at);
    if (started === 1) await held.promise;
    at -= 1;
  });
  const review = unwaited(() => sensing.reviewsPass());
  review();
  await sensing.tasksPass();
  review(); // asked twice more while the first is held up
  await sensing.tasksPass();
  review();
  await drained();
  expect(ran).toEqual(['outbox 1.1', 'tick 1.1', 'outbox 1.1', 'tick 1.1']);
  expect(started).toBe(1);
  held.resolve(undefined);
  await drained();
  expect(started).toBe(2); // once more for all that asked meanwhile
  expect(most).toBe(1);
});

test('a failing pass leaves the other running', async () => {
  aTask('1.1');
  const ran: string[] = [];
  watched(ran);
  spyOn(reviews, 'tick').mockImplementation(() => Promise.reject(new Error('no reviews today')));
  spyOn(outbox, 'tick').mockImplementation(() => Promise.reject(new Error('no outbox today')));
  await sensing.pollOnce();
  await sensing.pollOnce();
  expect(ran).toEqual(['tick 1.1', 'tick 1.1']);
  expect(reviews.tick).toHaveBeenCalledTimes(2);
});

test('a task the reviews pass has in hand is left to the next tasks pass', async () => {
  const k = keyOf(aTask('1.1'));
  aTask('2.1');
  const ran: string[] = [];
  watched(ran);
  const held = Promise.withResolvers<undefined>();
  const inHand = claim(k, () => held.promise);
  await sensing.tasksPass();
  expect(ran).toEqual(['outbox 2.1', 'tick 2.1']);
  held.resolve(undefined);
  await inHand;
  await sensing.tasksPass();
  expect(ran.slice(2)).toEqual(['outbox 1.1', 'tick 1.1', 'outbox 2.1', 'tick 2.1']);
});
