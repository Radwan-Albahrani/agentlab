// A turn cut while this machine's internet is down waits instead of failing, goes on once it is back, however often it
// is cut, and ends as any other turn does.
import { bot, fresh, t3Quiet } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import { publish } from '#backend/src/features/companions/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { machine, tasking as tasks } from '#backend/src/features/tasks/index.ts';
import { network } from '#backend/src/core/utils/network.ts';
import { aTask, agentSends, snapshot } from '#tests/backend/support/companion/helpers-tasks.ts';

beforeEach(fresh);
afterEach(() => {
  mock.restore();
});

const CUT = JSON.stringify({
  type: 'error',
  title: 'Provider error',
  failure: { message: 'API Error: Connection dropped (ECONNRESET). Check the gateway set in ANTHROPIC_BASE_URL.' },
});

function turn(status: string, done: string, running = false, error = ''): void {
  spyOn(t3, 'snapshot').mockImplementation(snapshot(status, null, { last_done: done, running, error }));
}

test('a turn cut twice waits each time, is told to go on once the internet is back, and ends as answered', async () => {
  t3Quiet();
  const sent: string[] = [];
  spyOn(t3, 'send').mockImplementation((_tid, msg) => {
    sent.push(msg);
    return Promise.resolve({ ok: true });
  });
  const online = spyOn(network, 'online');
  const t = aTask();

  for (const done of ['2026-11-16T15:52:00.000Z', '2026-11-16T17:00:00.000Z']) {
    online.mockResolvedValue(false);
    turn('failed', done, false, CUT);
    await tasks.tick(t);
    await tasks.tick(t); // still down: it waits and says nothing to the chat
    expect([machine.running(t), t.paused?.why]).toEqual([true, 'offline']);
    expect(publish.card('k', t).outcome).toBe('Waiting for the internet');

    online.mockResolvedValue(true);
    if (!t.paused) throw new Error('not waiting');
    t.paused.at -= 11 * MINUTE_MS;
    t.paused.checked = t.paused.at;
    await tasks.tick(t);
    expect(sent.pop()).toStartWith('Continue: the internet of this machine was down');

    turn('failed', done, true); // the chat runs again
    await tasks.tick(t);
    expect(t.paused).toBeUndefined();
  }

  turn('completed', '2026-11-16T18:00:00.000Z');
  t.latest = 'Reviewed.';
  await agentSends(t, [{ type: 'message', to: 'thread', text: 'Reviewed.' }]);
  await tasks.tick(t);
  expect([machine.running(t), machine.outcome(t)]).toEqual([false, 'answered']);
  expect(bot.text()).not.toContain('failed');
});
