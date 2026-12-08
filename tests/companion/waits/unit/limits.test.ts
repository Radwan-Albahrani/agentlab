import { bot, fresh, t3Quiet } from '../../support/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { epoch, stamp } from '@agentlab/t3/db';
import * as limits from '@agentlab/t3/db/limits';
import * as machine from '#companion/src/machine.ts';
import * as publish from '#companion/src/publish.ts';
import * as t3 from '#companion/src/t3.ts';
import * as tasks from '#companion/src/tasks.ts';
import { say } from '@agentlab/platform/chat/when';
import { aTask, snapshot } from '../../support/helpers-tasks.ts';

beforeEach(fresh);
afterEach(() => {
  mock.restore();
});

const NOW = Date.UTC(2026, 10, 16, 20, 0) / 1000; // 23:00 in Riyadh (UTC+3)
const IN_AN_HOUR = Date.now() / 1000 + 3600;

function utc(y: number, mo: number, d: number, h: number, mi: number): number {
  return Date.UTC(y, mo - 1, d, h, mi) / 1000;
}

function local(y: number, mo: number, d: number, h: number, mi: number): number {
  return new Date(y, mo - 1, d, h, mi).getTime() / 1000;
}

// An error turn item as T3 writes it for a usage limit.
function t3Error(resetAt: number): string {
  return JSON.stringify({
    type: 'error',
    title: 'Usage limit reached',
    failure: {
      class: 'usage_limit',
      message: 'Claude API rate limit reached. Try again later.',
      code: 'api_error_429',
      retryable: true,
      resetAt: new Date(resetAt * 1000).toISOString().replace('.000Z', 'Z'),
    },
  });
}

test.each([
  ["You've hit your 5-hour limit · resets 1:50am (Asia/Riyadh)", utc(2026, 11, 16, 22, 50)],
  ['5-hour limit reached ∙ resets 1am (UTC)', utc(2026, 11, 17, 1, 0)],
  ['Claude usage limit reached. Your limit will reset at 2pm (Europe/Berlin).', utc(2026, 11, 17, 13, 0)],
  ['Claude AI usage limit reached|1794783000', 1794783000],
  ['Claude usage limit reached. This turn is paused until the 5-hour limit resets in 1h 31m.', NOW + 5460],
  ["You've hit your usage limit. Upgrade to Pro or try again in 2 hours 5 minutes.", NOW + 7500],
  ['5-hour limit reached', null],
])('usage limits are read with their reset time: %p', (text, resets) => {
  expect(limits.parse(text, NOW)).toEqual([true, resets]);
});

test('a time without a zone is local and a past time means tomorrow', () => {
  const now = local(2026, 11, 16, 16, 0);
  expect(limits.parse("You've hit your usage limit. Upgrade to Pro or try again at 3:05 PM.", now)).toEqual([
    true,
    local(2026, 11, 17, 15, 5),
  ]);
  expect(limits.parse('Usage limit reached, try again at Nov 21st, 2026 4:48 PM.', now)[1]).toBe(
    local(2026, 11, 21, 16, 48),
  );
});

test.each([
  'Selected model is at capacity. Please try a different model.',
  'exceeded retry limit, last status: 429',
  '',
])('passing errors are not usage limits: %p', (text) => {
  expect(limits.parse(text, NOW)).toEqual([false, null]);
  expect(limits.fromError(JSON.stringify({ failure: { class: 'provider_error', message: text } }), NOW)).toEqual([
    false,
    null,
  ]);
});

test("T3's error item gives the class and reset", () => {
  const reset = utc(2026, 11, 16, 22, 50);
  expect(limits.fromError(t3Error(reset), NOW)).toEqual([true, reset]);
});

function turn(status: string, done = '2026-11-16T20:00:00.000Z', running = false): void {
  spyOn(t3, 'snapshot').mockImplementation(snapshot(status, null, { last_done: done, running }));
}

// A chat stopped by a usage limit; -> what was sent to it.
function limited(): string[] {
  t3Quiet();
  const sent: string[] = [];
  spyOn(t3, 'send').mockImplementation((_tid, msg) => {
    sent.push(msg);
    return Promise.resolve({ ok: true });
  });
  spyOn(t3, 'runError').mockReturnValue(t3Error(IN_AN_HOUR));
  turn('failed');
  return sent;
}

test('a usage limit pauses until T3 resumes, then finishes without a failure', async () => {
  const sent = limited();
  const t = aTask();
  await tasks.tick(t);
  expect(machine.running(t)).toBe(true);
  expect(Math.abs((t.paused?.resumes_at ?? 0) - IN_AN_HOUR)).toBeLessThan(1.01); // T3 writes whole seconds
  expect(sent).toEqual([]);
  expect(t.retry?.state ?? 'idle').toBe('idle');
  expect(bot.text()).toContain(`Out of usage until ${say(t.paused?.resumes_at ?? 0, 'near')}; I'll answer then.`);
  expect(bot.text()).not.toContain('failed');
  const card = publish.card('k', t);
  expect<unknown[]>([card.status, card.phase, card.resumesAtMs]).toEqual([
    'paused',
    'paused',
    t.paused?.resumes_at ? Math.round(t.paused.resumes_at * 1000) : null,
  ]);

  await tasks.tick(t); // still the same failed run: waits
  expect(machine.running(t)).toBe(true);
  expect(sent).toEqual([]);

  turn('failed', undefined, true); // T3's continuation run
  await tasks.tick(t);
  expect('paused' in t).toBe(false);
  expect(publish.card('k', t).status).toBe('working');

  spyOn(t3, 'runError').mockReturnValue('');
  turn('completed', '2026-11-16T23:00:00.000Z');
  t.latest = 'The queue is empty.';
  await tasks.tick(t);
  expect(machine.running(t)).toBe(false);
  expect(machine.outcome(t)).toBe('answered');
  expect(sent).toEqual([]);
});

test('the companion only waits and ends the turn if nothing starts the chat again', async () => {
  const sent = limited();
  const t = aTask();
  await tasks.tick(t);
  if (!t.paused) throw new Error('not paused');
  t.paused.resumes_at = epoch(stamp()) - 14 * 60;
  await tasks.tick(t);
  expect(machine.running(t)).toBe(true); // within the 15 minutes the agent's resumer gets
  t.paused.resumes_at -= 2 * 60;
  await tasks.tick(t);
  expect(sent).toEqual([]); // the resumer says "continue", never the companion
  expect(machine.running(t)).toBe(false);
});

test('a wait whose chat the owner settled ends cancelled, its line saying so instead of a resume time', async () => {
  const sent = limited();
  const t = aTask();
  await tasks.tick(t);
  expect(bot.text()).toContain('Out of usage until');
  const closed = spyOn(t3, 'pauseClosed').mockResolvedValue('marked settled in T3');
  await tasks.tick(t);
  expect(closed).toHaveBeenCalledWith(t.thread);
  expect([machine.running(t), machine.outcome(t), 'paused' in t]).toEqual([false, 'stopped', false]);
  expect(t.pause_closed).toBe('marked settled in T3');
  expect(publish.card('k', t).status).not.toBe('paused');
  expect(bot.text()).toContain('cancelled: marked settled in T3');
  expect(sent).toEqual([]); // nothing said to the chat
});

const POOL =
  'API Error: Server is temporarily limiting requests (not your usage limit) · No account can serve this request for ' +
  'claude-opus-5-5: all 2 accounts are at their quota or rate limit. Quota resets in 2h 37m.';
const NO_RESET = JSON.stringify({
  type: 'error',
  failure: { class: 'usage_limit', message: 'Claude API rate limit reached. Try again later.' },
});

test("an account pool's reset time is read from the chat's words when T3's error lacks it", () => {
  expect(limits.fromError(NO_RESET, NOW)).toEqual([true, null]);
  expect(limits.fromRun(NO_RESET, ['Working on it…', POOL], NOW)).toEqual([true, NOW + 2 * 3600 + 37 * 60]);
  expect(limits.fromRun(NO_RESET, [], NOW)).toEqual([true, null]);
  const reset = utc(2026, 11, 16, 22, 50);
  expect(limits.fromRun(t3Error(reset), [POOL], NOW)).toEqual([true, reset]); // T3's own reset time comes first
});

test('a normal ending counts only if its last words are a short limit notice', () => {
  expect(limits.fromRun('', ["You've hit your 5-hour limit · resets 1am (UTC)"], NOW)[0]).toBe(true);
  expect(limits.fromRun('', ['Done. ' + 'The usage limit page now shows resets in 1h. '.repeat(10)], NOW)).toEqual([
    false,
    null,
  ]);
  const passing = JSON.stringify({ failure: { class: 'provider_error', message: 'overloaded' } });
  expect(limits.fromRun(passing, ['x'.repeat(300)], NOW)).toEqual([false, null]);
});

test('a pool limit pauses until its reset', async () => {
  limited();
  spyOn(t3, 'runError').mockReturnValue(NO_RESET);
  const t = aTask({ extra: { latest: POOL } });
  await tasks.tick(t);
  const stopped = epoch('2026-11-16T20:00:00.000Z');
  expect(machine.running(t)).toBe(true);
  expect(t.paused?.resumes_at).toBe(stopped + 2 * 3600 + 37 * 60);
});

test('a limit notice as the answer pauses too', async () => {
  limited();
  spyOn(t3, 'runError').mockReturnValue('');
  const t = aTask({ extra: { latest: "You've hit your 5-hour limit · resets 1:50am (Asia/Riyadh)" } });
  await tasks.tick(t);
  expect(machine.running(t)).toBe(true);
  expect(t.paused?.resumes_at).toBeTruthy();
});

// --- the line watchdog: no line says "thinking…" forever ----------------------------------------------------------

// A running turn whose line was posted long ago and never changed since.
function stale(o: Parameters<typeof aTask>[0] = {}): ReturnType<typeof aTask> {
  t3Quiet();
  const t = aTask(o);
  if (t.line) t.line.since = Date.now() / 1000 - tasks.LINE_STALE - 60;
  return t;
}

function lastLine(): string {
  return JSON.stringify(bot.updates.at(-1) ?? {});
}

test('a stale line held by the usage limit says when the agent answers', async () => {
  const t = stale();
  machine.pause(t, Date.now() / 1000, IN_AN_HOUR, 'r1');
  await tasks.watchLine(t, Date.now() / 1000);
  expect(lastLine()).toContain(`Out of usage until ${say(IN_AN_HOUR, 'near')}; I'll answer then.`);
  const edits = bot.updates.length;
  await tasks.watchLine(t, Date.now() / 1000 + tasks.LINE_STALE + 1); // nothing new to say: no edit
  expect(bot.updates.length).toBe(edits);
});

test('a stale line of a chat not started yet, or of an agent that is down, says so', async () => {
  const t = stale({ extra: { thread: '' } });
  await tasks.watchLine(t, Date.now() / 1000);
  expect(lastLine()).toContain('to start the chat; I keep trying.');
  const u = stale();
  spyOn(t3, 'agentUp').mockResolvedValue(false);
  await tasks.watchLine(u, Date.now() / 1000);
  expect(lastLine()).toContain("isn't answering right now; I'll carry on once it is back.");
});

test('a line left at "thinking…" says the turn is still going; a line the pass keeps current is left alone', async () => {
  const t = stale();
  await tasks.watchLine(t, Date.now() / 1000);
  expect(lastLine()).toContain('Still working on it (');
  const edits = bot.updates.length;
  const kept = stale();
  kept.last_status = ':seedling: Reading the logs';
  await tasks.watchLine(kept, Date.now() / 1000);
  expect(bot.updates.length).toBe(edits);
  const recent = aTask();
  if (recent.line) recent.line.since = Date.now() / 1000;
  await tasks.watchLine(recent, Date.now() / 1000);
  expect(bot.updates.length).toBe(edits);
});
