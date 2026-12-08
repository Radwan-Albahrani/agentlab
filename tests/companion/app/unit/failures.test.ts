// Failure handling, one owner per meaning: a refused send (chat.must), a message that is gone (chat.gone), background
// work (guarded, later) and lookups that failed (asked again, never cached).
import { bot, fresh, slack } from '../../support/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import * as chat from '#companion/src/chat/index.ts';
import { useSlack } from '#companion/src/chat/slack-ref.ts';
import { log } from '#companion/src/config.ts';
import { guarded, later, settled, whenReachable } from '#companion/src/later.ts';
import * as requests from '#companion/src/requests.ts';
import type { Json } from '#companion/src/shapes.ts';

beforeEach(async () => {
  await fresh();
  useSlack(slack);
});
afterEach(() => {
  mock.restore();
});

test("a refused send raises with the app's reason, else names what was refused", () => {
  spyOn(chat, 'lastError').mockReturnValue('channel_not_found');
  expect(() => chat.must(null, 'the card')).toThrow(/^channel_not_found$/);
  expect(() => chat.must(null, 'the card')).toThrow(chat.RefusedError);
  spyOn(chat, 'lastError').mockReturnValue('');
  expect(() => chat.must(false, 'the card')).toThrow(/^Slack refused the card$/);
  expect(chat.must('17.5', 'the card')).toBe('17.5');
  expect(chat.must(true, 'the edit')).toBe(true);
});

test("only the app's own gone errors mean a message is gone", () => {
  expect(chat.gone('D_OWNER', "The request to the Slack API failed. {'ok': False, 'error': 'message_not_found'}")).toBe(
    true,
  );
  expect(chat.gone('D_OWNER', 'cant_update_message')).toBe(true);
  expect(chat.gone('D_OWNER', 'edit_window_closed')).toBe(true);
  expect(chat.gone('D_OWNER', "{'ok': False, 'error': 'ratelimited'}")).toBe(false);
  expect(chat.gone('D_OWNER', '')).toBe(false);
});

// Every line the companion's log writes, as text.
function logged(): string[] {
  const lines: string[] = [];
  for (const level of ['info', 'warn', 'error'] as const) {
    spyOn(log, level).mockImplementation((...parts: unknown[]) => {
      lines.push(parts.map(String).join(' '));
    });
  }
  return lines;
}

test('a guarded failure logs its line and stack once per new error, and its recovery once', async () => {
  const lines = logged();
  const broken = (why: string) => () => {
    throw new Error(why);
  };
  await guarded('polls', broken('x'));
  await guarded('polls', broken('x')); // the same error again: already said
  expect(lines.filter((l) => l.startsWith('polls failed:'))).toEqual(['polls failed: Error: x']);
  expect(lines.filter((l) => l.includes('at ')).length).toBe(1); // its stack
  await guarded('polls', broken('y')); // a new error: its line and stack too
  expect(lines.filter((l) => l.startsWith('polls failed:'))).toHaveLength(2);
  await guarded('polls', () => undefined);
  expect(lines.at(-1)).toBe('polls works again');
  await guarded('polls', () => undefined);
  expect(lines.filter((l) => l.includes('works again'))).toHaveLength(1);
});

test('a later job that fails is logged and the next one still runs', async () => {
  const lines = logged();
  let done = false;
  later('lookup', () => {
    throw new Error('ts');
  });
  later('done', () => {
    done = true;
  });
  await settled();
  expect(done).toBe(true);
  expect(lines.some((l) => l.startsWith('lookup failed: Error: ts'))).toBe(true);
});

test('a failed lookup is asked again on the next call', async () => {
  requests.known.clear();
  const calls: string[] = [];
  const info = bot.users.info;
  spyOn(bot.users, 'info').mockImplementation(({ user }: { user: string }): Promise<Json> => {
    calls.push(user);
    if (calls.length === 1) return Promise.reject(new Error('ratelimited'));
    return Promise.resolve({ ok: true, user: { id: user, real_name: 'Alex' } });
  });
  expect(await requests.teamMember('U_ALEX')).toBe(false);
  expect(await requests.teamMember('U_ALEX')).toBe(true);
  expect(await requests.teamMember('U_ALEX')).toBe(true);
  expect(calls).toEqual(['U_ALEX', 'U_ALEX']); // the answer is kept, the failure was not
  bot.users.info = info;
});

test('a call to a service that is restarting is tried again, quietly, and any other error goes straight through', async () => {
  const waits: number[] = [];
  const sleep = (ms: number): Promise<void> => {
    waits.push(ms);
    return Promise.resolve();
  };
  let calls = 0;
  const flaky = (): Promise<string> => {
    calls++;
    return calls < 3
      ? Promise.reject(new Error('Unable to connect. Is the computer able to access the url? ECONNREFUSED'))
      : Promise.resolve('up');
  };
  expect(await whenReachable(flaky, 10, 3000, sleep)).toBe('up');
  expect(waits).toEqual([3000, 3000]);
  // a service that stays down fails after its tries; another error is not retried
  const refused = (): Promise<never> => Promise.reject(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }));
  const down = await whenReachable(refused, 2, 1, sleep).catch((e: unknown) => e);
  expect((down as Error).message).toBe('x');
  const other = mock(() => Promise.reject(new Error('not_in_channel')));
  const gone = await whenReachable(other, 10, 1, sleep).catch((e: unknown) => e);
  expect((gone as Error).message).toBe('not_in_channel');
  expect(other).toHaveBeenCalledTimes(1);
});
