// The sending rules are told once when a task starts; a later turn repeats them only when they changed since (an old task
// has no fingerprint, so its next turn counts as changed).
import { bot, fresh, slack, t3Quiet } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { chat, useSlack } from '#backend/src/features/channels/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { key, prompts, state, tasking as tasks } from '#backend/src/features/tasks/index.ts';
import { aTask } from '#tests/backend/support/companion/helpers-tasks.ts';

const HEADING = '## How to send (updated)';

beforeEach(async () => {
  await fresh();
  useSlack(slack);
  spyOn(bot.conversations, 'history').mockResolvedValue({ ok: true, messages: [] });
  t3Quiet();
});
afterEach(() => {
  mock.restore();
});

// Every message the task's follow-ups send to T3.
function sentToT3(): string[] {
  const sent: string[] = [];
  spyOn(t3, 'send').mockImplementation((_tid, msg) => {
    sent.push(msg);
    return Promise.resolve({ ok: true });
  });
  return sent;
}

test('an old task gets the current sending rules on its next turn, once', async () => {
  const sent = sentToT3();
  const task = aTask({ running: false });
  expect(task.sending_rules).toBeUndefined();
  await tasks.followUp(task, 'the second one', null, '9.5', 'thread');
  await tasks.followUp(task, 'and the third', null, '9.6', 'thread');
  expect(sent).toHaveLength(2);
  expect(sent[0]).toContain(HEADING);
  expect(sent[0]).toContain('/send.json');
  expect(sent[0]).toContain('no longer posted anywhere'); // the old final message and its NO_REPLY and NO_ACTION lines
  expect(sent[0]).toContain('`NO_REPLY` or `NO_ACTION` line does nothing now');
  expect(sent[1]).not.toContain(HEADING);
  expect(task.sending_rules).toBe(prompts.sendingFingerprint());
});

test('a colleague turn of an old task gets it too', async () => {
  const sent = sentToT3();
  const task = aTask({ running: false, kind: 'colleague', who: 'U_ALEX' });
  await tasks.followUp(task, 'one more thing', null, '9.5', 'thread', 'U_ALEX');
  expect(sent[0]).toContain(HEADING);
});

test('a task started now was told the rules, so its turns do not repeat them', async () => {
  const sent = sentToT3();
  const briefs: string[] = [];
  spyOn(t3, 'startThread').mockImplementation((_p, _t, message) => {
    briefs.push(message);
    return Promise.resolve(['T_NEW', '']);
  });
  await tasks.start('D_OWNER', '80.1', '80.1', 'how many open PRs?');
  expect(briefs[0]).toContain('## Sending');
  const task = state.tasks[key('D_OWNER', '80.1')];
  if (!task) throw new Error('the task was not kept');
  expect(task.sending_rules).toBe(prompts.sendingFingerprint());
  await tasks.followUp(task, 'and the second?', null, '80.2', 'thread');
  expect(sent).toHaveLength(1);
  expect(sent[0]).not.toContain(HEADING);
});

test('a change in the rules reaches a task that was told the old ones', async () => {
  const sent = sentToT3();
  const task = aTask({ running: false, extra: { sending_rules: prompts.sendingFingerprint() } });
  await tasks.followUp(task, 'the second one', null, '9.5', 'thread');
  expect(sent[0]).not.toContain(HEADING);
  // a second chat app connects: the rules grow the "on" field
  spyOn(chat, 'apps').mockReturnValue(['slack', 'whatsapp']);
  await tasks.followUp(task, 'the third one', null, '9.6', 'thread');
  expect(sent[1]).toContain(HEADING);
  expect(sent[1]).toContain('"on": "whatsapp"');
  await tasks.followUp(task, 'the fourth one', null, '9.7', 'thread');
  expect(sent[2]).not.toContain(HEADING);
});

test('the fingerprint ignores the date and the task, so only a rules change moves it', () => {
  expect(prompts.sendingFingerprint()).toBe(prompts.sendingFingerprint());
  expect(prompts.sendingFingerprint()).toMatch(/^[0-9a-f]{12}$/);
  expect(prompts.sendingUpdate(prompts.sendingFingerprint(), 'box', 'Sam')).toBe('');
  expect(prompts.sendingUpdate(undefined, 'box', 'Sam')).toContain('box/send.json');
});
