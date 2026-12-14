// Every message that reaches a person or channel is recorded once, as it was sent (the messages table, which the hub's
// Sent list reads), whichever path sent it; a message that never went is not recorded.
import { click, fresh, ROUTE, slack } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { messages } from '@agentlab/platform/companion/tables';
import { chat, useSlack } from '#backend/src/features/channels/index.ts';
import { COMP } from '#tests/backend/support/companion/env.ts';
import { notices, outbox, send } from '#backend/src/features/outbox/index.ts';
import { keyOf, machine, newTask, type Task } from '#backend/src/features/tasks/index.ts';
import { agentSends } from '#tests/backend/support/companion/helpers-tasks.ts';

beforeEach(async () => {
  await fresh();
  useSlack(slack);
  COMP.db.delete(messages).run();
});
afterEach(() => {
  mock.restore();
});

const recorded = () => COMP.db.select().from(messages).all();

function taskIn(channel = 'C_TECH', thread = '300.1', guest: string | null = null): Task {
  const t = newTask(channel, thread, 'T1', 'logo', `${channel}-${thread}`, thread, null, ROUTE, {
    party: machine.partyOf(guest),
  });
  if (guest) machine.openCase(t, 'own', { ch: 'D_OWNER', ts: '900.1' }, { ch: 'D_OWNER', ts: '899.1' });
  machine.beginTurn(t, guest ? 'colleague' : 'owner', 'thread');
  mkdirSync(join(outbox.outboxFolder(), t.outbox), { recursive: true });
  return t;
}

test('a message to a channel is recorded once, with its text and the link to it', async () => {
  const t = taskIn();
  await agentSends(t, [{ type: 'message', to: '#ask-tech', text: 'Release today!' }]);
  const [one, ...others] = recorded();
  expect(others).toEqual([]);
  expect(one).toMatchObject({ source: 'post', task: keyOf(t), to: '#ask-tech', text: 'Release today!', ok: true });
  expect(one?.title).toContain('posted in');
  expect(one?.link).toContain('C_TECH');
});

test('a message to someone by DM is recorded when the owner sends it, with its files and the link to that DM', async () => {
  const t = taskIn();
  writeFileSync(join(outbox.outboxFolder(), t.outbox, 'sheet.xlsx'), 'x');
  await agentSends(t, [{ type: 'message', to: 'Ali', text: 'The sheet.', files: ['sheet.xlsx'] }]);
  expect(recorded()).toEqual([]); // it waits for the owner's yes: nothing went
  await click('post_send');
  const [one, ...others] = recorded();
  expect(others).toEqual([]);
  expect(one).toMatchObject({ source: 'post', text: 'The sheet.', files: ['sheet.xlsx'] });
  expect(one?.link).toContain('/archives/D_U_ALI/p');
});

test("a message to a case's colleague is recorded once, in the case it belongs to", async () => {
  const t = taskIn('C_TECH', '300.1', 'U_ALEX');
  await agentSends(t, [{ type: 'message', to: 'colleague', text: 'Logo is bigger now' }]);
  const [one, ...others] = recorded();
  expect(others).toEqual([]);
  expect(one).toMatchObject({ source: 'message', task: keyOf(t), text: 'Logo is bigger now' });
});

test('a message the owner has not approved, or that was refused, is not recorded', async () => {
  const t = taskIn('C_TECH', '300.1', 'U_ALEX');
  await agentSends(t, [{ type: 'message', to: '#random', text: 'Needs the owner first' }]); // a preview card only
  await agentSends(t, [{ type: 'message', to: 'nobody at all', text: 'No such person' }]);
  expect(recorded()).toEqual([]);
});

test('send records a message only when the chat app took it, with the link to a DM too', async () => {
  const sent = await send({
    source: 'reminder',
    to: 'Ali',
    title: 'Reminded Ali',
    text: 'The release waits',
    channel: 'D_U_ALI',
    thread: null,
    post: { md: 'The release waits' },
  });
  expect(sent).toBeTruthy();
  expect(recorded()).toMatchObject([{ source: 'reminder', to: 'Ali', text: 'The release waits', ok: true }]);
  expect(recorded()[0]?.link).toContain('/archives/D_U_ALI/p');
  spyOn(chat, 'post').mockResolvedValue(null);
  COMP.db.delete(messages).run();
  const refused = await send({
    source: 'reminder',
    to: 'Ali',
    title: 'Reminded Ali',
    channel: 'D_U_ALI',
    thread: null,
  });
  expect(refused).toBeNull();
  expect(recorded()).toEqual([]);
});

test('no path writes a sent activity event by hand: COMP.sent is the one record, and it writes the event', () => {
  const root = join(import.meta.dir, '../../../../apps/backend/src');
  const by = /\.event\(\s*['"](sent|files)['"]/;
  const found = [...new Bun.Glob('**/*.ts').scanSync(root)].filter((f) => by.test(readFileSync(join(root, f), 'utf8')));
  expect(found).toEqual([]);
});

test("the hub's test message is recorded as a notice to the owner", async () => {
  await notices.test('slack');
  const [one, ...others] = recorded();
  expect(others).toEqual([]);
  expect(one).toMatchObject({ source: 'notice', to: 'you' });
  expect(one?.title).toStartWith('Test message on');
});
