// A task tagged where the companion cannot post runs in the thread under its own notice in the asker's private chat. Slack
// notifies nobody of a reply there, so the turn's first answer and what waits for them are also sent to the chat; nothing
// else is, and never outside that thread.
import { bot, fresh, ROUTE, slack } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chat, useSlack } from '#backend/src/features/channels/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { outbox } from '#backend/src/features/outbox/index.ts';
import { ledger, machine, newTask, tasking, type Json, type Task } from '#backend/src/features/tasks/index.ts';
import { agentSends, aSnapshot } from '#tests/backend/support/companion/helpers-tasks.ts';

beforeEach(async () => {
  await fresh();
  useSlack(slack);
});
afterEach(() => {
  mock.restore();
});

const HERE = '700.1';

function made(channel: string, elsewhere: boolean): Task {
  const t = newTask(channel, HERE, 'T1', 'numbers', `${channel}-${HERE}`, HERE, null, ROUTE, {
    party: machine.partyOf(null),
    audit: {
      by: 'U_OWNER',
      via: 'x',
      approved_by: null,
      for: null,
      at: 0,
      ...(elsewhere ? { elsewhere: 'their Slack DM with Sam' } : {}),
    },
  });
  machine.beginTurn(t, 'owner', 'thread');
  mkdirSync(join(outbox.outboxFolder(), t.outbox), { recursive: true });
  return t;
}

const sent = (): Json[] => bot.messages.filter((m) => m['thread_ts'] === HERE);
const loud = (): unknown[] => sent().map((m) => m['reply_broadcast'] === true);

test('the first answer of a turn is sent to the chat too, the second is not', async () => {
  const t = made('D_OWNER', true);
  await agentSends(t, [
    { type: 'message', to: 'thread', text: 'Done' },
    { type: 'message', to: 'thread', text: 'And one more thing' },
  ]);
  expect(loud()).toEqual([true, false]);
});

test('each new turn notifies again', async () => {
  const t = made('D_OWNER', true);
  await agentSends(t, [{ type: 'message', to: 'thread', text: 'Done' }]);
  await Bun.sleep(2);
  machine.retakeTurn(t, 'owner', 'thread');
  await agentSends(t, [{ type: 'message', to: 'thread', text: 'Done again' }]);
  expect(loud()).toEqual([true, true]);
});

test('a preview waiting for the owner is sent to the chat, even after an answer', async () => {
  const t = made('D_OWNER', true);
  await agentSends(t, [
    { type: 'message', to: 'thread', text: 'I drafted it' },
    { type: 'message', to: 'U_ALI', text: 'Hi Sam, it is done' },
  ]);
  expect(loud()).toEqual([true, true]);
});

test('an approval waiting for the owner is sent to the chat', async () => {
  const t = made('D_OWNER', true);
  await agentSends(t, [{ type: 'approval', action: 'delete the old export' }]);
  expect(loud()).toEqual([true]);
});

test("a guest's answer is sent to their own chat, and nothing copied to the owner is", async () => {
  const t = made(await chat.openDm('U_ALEX'), true); // opened for them, as the real tag does
  t.party = machine.partyOf('U_ALEX');
  machine.openCase(t, 'own', { ch: 'D_OWNER', ts: '901.1' }, { ch: 'D_OWNER', ts: '900.1' }, 'private');
  machine.retakeTurn(t, 'colleague', 'thread', 'U_ALEX');
  await agentSends(t, [{ type: 'message', to: 'colleague', text: 'It is 4 open pull requests' }]);
  expect(loud()).toEqual([true]);
  const others = bot.messages.filter((m) => m['thread_ts'] !== HERE);
  expect(others.filter((m) => m['reply_broadcast'])).toEqual([]);
});

const states = (t: Task): unknown[] => ledger.items(t).map((i) => i.state);
const toOthers = (): Json[] => bot.messages.filter((m) => m['channel'] !== 'D_OWNER');

test('a message to the other person always waits for the owner, with review off too', async () => {
  const t = made('D_OWNER', true);
  t.preview = false;
  await agentSends(t, [
    { type: 'message', to: 'U_ALI', text: 'Hi Sam, it is done', approve: false },
    { type: 'message', to: '#random', text: 'It is done' },
  ]);
  expect(states(t)).toEqual(['awaiting_owner', 'awaiting_owner']);
  expect(toOthers()).toEqual([]);
});

test('and in a turn the owner typed in T3, even quoting their words', async () => {
  const t = made('D_OWNER', true);
  machine.endTurn(t, 'answered');
  spyOn(t3, 'snapshot').mockImplementation(() =>
    Promise.resolve({ ...aSnapshot('completed'), typed: 'Now send Ali the number, please.' }),
  );
  await agentSends(t, [{ type: 'message', to: 'U_ALI', text: 'It is 4', asked: 'send Ali the number' }]);
  expect(states(t)).toEqual(['awaiting_owner']);
  expect(toOthers()).toEqual([]);
});

test('a status line is not sent to the chat', async () => {
  const t = made('D_OWNER', true);
  await tasking.openLine(t, { channel: 'D_OWNER', thread: HERE, audience: 'owner' });
  expect(loud()).toEqual([false]);
});

test.each([
  ['a task not tagged elsewhere', 'D_OWNER', false],
  ['a channel thread', 'C_TECH', false],
  ['a place others read, whatever the task says', 'C_TECH', true],
] as const)('%s is never sent to the chat', async (_, channel, elsewhere) => {
  const t = made(channel, elsewhere);
  await agentSends(t, [{ type: 'message', to: 'thread', text: 'Done' }]);
  expect(loud()).toEqual([false]);
});
