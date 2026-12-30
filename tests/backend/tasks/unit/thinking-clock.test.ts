// The clock on a running turn's thinking line: it steps while the pass sees the chat run, says nothing the agent wrote,
// stays within its budget and never writes over a line that moved on. Time is faked: `run` walks it second by second.
import { bot, fresh, t3Quiet } from '#tests/backend/support/companion/harness.ts';
import { COMP } from '#tests/backend/support/companion/env.ts';
import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import { ErrorCode } from '@slack/web-api';
import { CLOCK_LINE } from '@agentlab/core/channels';
import { chat } from '#backend/src/features/channels/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { closeLine } from '#backend/src/features/tasks/utils/progress.ts';
import { machine, state, tasking as tasks, type Task } from '#backend/src/features/tasks/index.ts';
import { aTask, snapshot } from '#tests/backend/support/companion/helpers-tasks.ts';

const START = Date.parse('2026-11-16T20:00:00.000Z');
let at = 0; // seconds since START

beforeEach(async () => {
  await fresh();
  setSystemTime(new Date(START));
  at = 0;
  t3Quiet();
  running();
});

afterEach(() => {
  tasks.resetClocks();
  mock.restore();
  setSystemTime();
});

function running(extra: Parameters<typeof snapshot>[2] = {}): void {
  spyOn(t3, 'snapshot').mockImplementation(snapshot(null, null, { running: true, ...extra }));
}

const aLine = (n: number, extra: Partial<Task> = {}): Task =>
  aTask({ extra: { thread: `T${n}`, thread_ts: `${n}.1`, line: { ch: 'C9', ts: `ts${n}`, since: START }, ...extra } });

// Walks `seconds`: the pass looks at each task every 3 s (`look` false: it can't), the ticker beats every second.
async function run(list: Task[], seconds: number, look = true): Promise<void> {
  for (let i = 0; i < seconds; i++) {
    if (look && at % 3 === 0) for (const t of list) await tasks.tick(t);
    at += 1;
    setSystemTime(new Date(START + at * 1000));
    tasks.beat();
    for (const t of list) if (t.line) await tasks.clockIdle(t.line.ts);
  }
}

// Every edit of a line, as [ts, the words shown].
const edits = (): [string, string][] =>
  bot.updates.map((u) => {
    const blocks = u['blocks'] as { elements: { text: string }[] }[];
    return [String(u['ts']), blocks[0]?.elements[0]?.text ?? ''];
  });
const words = (): string[] => edits().map(([, w]) => w);

test('it steps the clock, counts minutes after the first, and slows down with time', async () => {
  const t = aLine(1);
  await run([t], 4);
  expect(words()).toEqual([]);
  await run([t], 16);
  expect(words()).toEqual(['🕛 thinking…', '🕒 thinking…', '🕕 thinking…', '🕘 thinking…']);
  await run([t], 40);
  expect(words()).toHaveLength(12); // 12 in the first minute
  expect(words().at(-1)).toBe('🕘 thinking… 1 min');
  await run([t], 300);
  expect(words().at(-1)).toEndWith(' thinking… 5 min');
  const before = words().length;
  await run([t], 60);
  expect(words().length - before).toBe(4); // past 2 minutes: every 15 s
  await run([t], 600);
  const late = words().length;
  await run([t], 180);
  expect(words().length - late).toBe(3); // past 15 minutes: once a minute
});

test('nothing the agent wrote is ever on it', async () => {
  const t = aLine(1, { title: 'Secret title' });
  running({
    messages: [['m1', new Date(START + 1000).toISOString(), 'Reading the secret file.']],
    workers: [['w1', 'Secret worker', true]],
  });
  await run([t], 90);
  expect(words().length).toBeGreaterThan(10);
  for (const w of words()) expect(w).toMatch(CLOCK_LINE);
});

test('a line with the step in it, which the owner alone reads, is left to say it', async () => {
  const t = aLine(1, { channel: 'D_OWNER' });
  running({ messages: [['m1', new Date(START + 1000).toISOString(), 'Reading the logs.']] });
  await run([t], 30);
  expect(words().filter((w) => CLOCK_LINE.test(w))).toEqual([]);
  expect(words().join(' ')).toContain('Reading the logs.');
});

test('it stops when the line closes, asks, waits or the turn ends', async () => {
  const closed = aLine(1);
  const waiting = aLine(2);
  const asking = aLine(3);
  await run([closed, waiting, asking], 30);
  await closeLine(closed, 'done');
  await tasks.sayLine(waiting, 'Out of usage until later.', ':double_vertical_bar:');
  machine.setAsking(asking, true);
  const before = edits().length;
  for (let i = 0; i < 30; i++) {
    at += 1;
    setSystemTime(new Date(START + at * 1000));
    tasks.beat();
  }
  expect(edits()).toHaveLength(before);
});

test('a turn whose chat is quiet stops its clock', async () => {
  const t = aLine(1);
  await run([t], 20);
  running({ running: false });
  await tasks.tick(t);
  const before = edits().length;
  await run([t], 30, false);
  expect(edits()).toHaveLength(before);
});

test('when the agent cannot be reached the clock stops and the watchdog says so', async () => {
  const t = aLine(1);
  await run([t], 30);
  await run([t], 31, false);
  const stopped = edits().length;
  await run([t], 300, false);
  expect(edits()).toHaveLength(stopped);
  spyOn(t3, 'agentUp').mockResolvedValue(false);
  await tasks.watchLine(t, Date.now());
  expect(words().at(-1)).toContain("isn't answering");
  await run([t], 30, false);
  expect(words().at(-1)).toContain("isn't answering");
  await run([t], 20); // back: "thinking" again, then the clock
  expect(words().at(-1)).toMatch(CLOCK_LINE);
});

test('a step on its way is never left on top of the closing words', async () => {
  const t = aLine(1);
  await run([t], 4);
  const real = bot.chat.update;
  const order: string[] = [];
  let release = (): void => undefined;
  spyOn(bot.chat, 'update').mockImplementation((kw) => {
    const blocks = JSON.stringify(kw['blocks']);
    if (!blocks.includes('🕛')) {
      order.push('close');
      return real(kw);
    }
    return new Promise((resolve) => {
      release = () => {
        order.push('step');
        resolve({ ok: true });
      };
    });
  });
  at += 2;
  setSystemTime(new Date(START + at * 1000));
  tasks.beat();
  const closing = closeLine(t, 'done');
  tasks.beat(Date.now() + 60_000); // nothing more starts meanwhile
  await Promise.resolve();
  expect(order).toEqual([]);
  release();
  await closing;
  expect(order).toEqual(['step', 'close']);
});

test('one slow step does not hold the other lines, and a line never has two at once', async () => {
  const slow = aLine(1);
  const other = aLine(2);
  const real = bot.chat.update;
  let held = 0;
  spyOn(bot.chat, 'update').mockImplementation((kw) => {
    if (kw['ts'] !== 'ts1') return real(kw);
    held += 1;
    return new Promise(() => undefined);
  });
  for (let i = 0; i < 40; i++) {
    if (at % 3 === 0) for (const t of [slow, other]) await tasks.tick(t);
    at += 1;
    setSystemTime(new Date(START + at * 1000));
    tasks.beat();
    await tasks.clockIdle('ts2');
  }
  expect(held).toBe(1);
  expect(edits().length).toBeGreaterThan(4);
});

test.each([
  [1, 12],
  [4, 20],
  [20, 20],
])('%i running lines make at most %i edits a minute', async (n, most) => {
  const list = Array.from({ length: n }, (_, i) => aLine(i + 1));
  await run(list, 60);
  expect(edits().length).toBeLessThanOrEqual(most);
  expect(edits().length).toBeGreaterThanOrEqual(most - 1);
  await run(list, 60);
  expect(edits().length).toBeLessThanOrEqual(2 * most);
  expect(new Set(edits().map(([ts]) => ts)).size).toBe(n);
});

test("a rate limit stops every step for as long as Slack says, and a failed one isn't retried or recorded", async () => {
  const t = aLine(1);
  await run([t], 4);
  let tried = 0;
  const limited = spyOn(bot.chat, 'update').mockImplementation(() => {
    tried += 1;
    return Promise.reject(
      Object.assign(new Error('rate limited'), { code: ErrorCode.RateLimitedError, retryAfter: 40 }),
    );
  });
  const event = spyOn(COMP, 'event');
  await run([t], 2);
  expect(tried).toBe(1);
  limited.mockRestore();
  await run([t], 37);
  expect(edits()).toEqual([]);
  await run([t], 3);
  expect(edits()).toHaveLength(1);
  expect(event).not.toHaveBeenCalled();
});

test('a step changes nothing the companion keeps', async () => {
  const t = aLine(1);
  await run([t], 3);
  const kept = JSON.stringify(state.tasks);
  const event = spyOn(COMP, 'event');
  const sent = spyOn(COMP, 'sent');
  for (let i = 0; i < 20; i++) {
    at += 1;
    setSystemTime(new Date(START + at * 1000));
    tasks.beat();
    await tasks.clockIdle('ts1');
  }
  expect(edits().length).toBeGreaterThan(2);
  expect(JSON.stringify(state.tasks)).toBe(kept);
  expect(event).not.toHaveBeenCalled();
  expect(sent).not.toHaveBeenCalled();
});

test("an app whose lines can't step gets the line as before", async () => {
  spyOn(chat, 'ticks').mockReturnValue(false);
  const t = aLine(1);
  await run([t], 70);
  expect(words().filter((w) => CLOCK_LINE.test(w))).toEqual([]);
});

test('after a restart the line goes on ticking', async () => {
  const t = aLine(1);
  await run([t], 20);
  tasks.resetClocks(); // all the ticker keeps is gone
  const before = edits().length;
  await run([t], 20);
  expect(edits().length).toBeGreaterThan(before + 1);
});

const CASE: Task['case'] = {
  head: 'card',
  mode: 'private',
  copy: { ch: 'D_OWNER', ts: '5.0' },
  private: { ch: 'D_OWNER', ts: '6.0' },
};

// A colleague's long job in their DM, then the owner types in its chat in T3.
async function ownerTypesInT3(extra: Partial<Task> = {}): Promise<Task> {
  const t = aTask({
    kind: 'colleague',
    who: 'U_ALEX',
    case: CASE,
    extra: { channel: 'D_ALEX', thread_ts: '7.1', line: { ch: 'D_ALEX', ts: 'ts7', since: START }, ...extra },
  });
  await run([t], 20);
  running({ typed: 'Also check the other service.' });
  await run([t], 3);
  return t;
}

test("a waiting colleague's line goes on ticking when the owner takes the turn over in T3", async () => {
  const t = await ownerTypesInT3();
  expect(t.turn?.by).toBe('t3');
  const before = edits().length;
  await run([t], 60);
  expect(edits().length).toBeGreaterThan(before + 5);
  expect(words().at(-1)).toEndWith(' thinking… 1 min');
  expect(words().at(-1)).toMatch(CLOCK_LINE);
  expect(bot.text()).not.toContain('T3');
  running({ running: false, started: true, last_status: 'completed', typed: 'Also check the other service.' });
  await run([t], 30);
  expect(words().at(-1)).toContain('Picked this up');
  expect(words().at(-1)).toEndWith('done');
  expect(t.line).toBeNull();
});

test('a later turn typed in T3 reopens no line for a colleague who has their answer', async () => {
  const t = aTask({
    running: false,
    kind: 'colleague',
    who: 'U_ALEX',
    case: CASE,
    extra: { channel: 'D_ALEX', thread_ts: '7.1', line: null },
  });
  running({ typed: 'One more thing.' });
  spyOn(t3, 'hasOpenRun').mockResolvedValue(true);
  await run([t], 60);
  expect(t.turn?.by).toBe('t3');
  expect(t.line).toBeNull();
  expect(bot.updates).toEqual([]);
  expect(bot.messages).toEqual([]);
});

test('a thread only the owner reads says it went on in T3', async () => {
  const t = aLine(1);
  await run([t], 3);
  running({ typed: 'Also check the other service.' });
  await run([t], 3);
  expect(bot.text()).toContain('continued in T3');
});

test("a wait's own words stay out of a thread others read", async () => {
  const t = aLine(1);
  running({ running: false, waiting: { kind: 'background', label: 'Deploying the secret', since: START } });
  await tasks.tick(t);
  expect(bot.text()).toContain('Waiting for a background step');
  expect(bot.text()).not.toContain('secret');
});
