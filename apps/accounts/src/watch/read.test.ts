import { describe, expect, test } from 'bun:test';
import { csvRows, readAnswer, ReadError } from './read.ts';
import { baselineOf, judge, tickWindow } from './rules.ts';
import { absolute, fill, Handover, Read, windowed } from './spec.ts';

const text = (t: string) => ({ content: [{ type: 'text', text: t }] });
const json = (v: unknown) => text(JSON.stringify(v));

// An error tracker's issue search, as such tools answer: JSON with a list of issues.
const ISSUES = {
  url: 'https://errors.example.com/issues/?query=x',
  issues: [
    { shortId: 'API-1', title: 'TypeError: x is undefined', occurrences: 12 },
    { shortId: 'API-2', title: 'Timeout calling payments', occurrences: 3 },
    { shortId: 'API-1', title: 'TypeError: x is undefined', occurrences: 2 },
  ],
};

// A log tool's answer: Markdown around a CSV table.
const LOGS = `# Query results

## results.csv

Effective range (_time): 2026-11-16T16:50:16Z to 2026-11-16T18:50:16Z.

event,level,n
payment_failed,error,41
"payment_retry, slow",warn,7


---
[Open in the log tool](<https://logs.example.com/query?x=1>)`;

describe('reading a tool answer', () => {
  test('rows counted, summed and split per group, with the link', () => {
    const count = Read.parse({ rows: ['issues'], op: 'count', link: ['url'] });
    expect(readAnswer(json(ISSUES), count)).toMatchObject({ groups: { '': 3 }, link: ISSUES.url });
    const sum = Read.parse({ rows: ['issues'], value: ['occurrences'], by: ['title'], op: 'sum' });
    expect(readAnswer(json(ISSUES), sum).groups).toEqual({
      'TypeError: x is undefined': 14,
      'Timeout calling payments': 3,
    });
    const none = readAnswer(json({ issues: [] }), count);
    expect(none.groups).toEqual({ '': 0 });
  });

  test('a value at the root, as a number or a numeric string', () => {
    const read = Read.parse({ value: ['data', 'p95'], op: 'value' });
    expect(readAnswer(json({ data: { p95: 812.5 } }), read).groups).toEqual({ '': 812.5 });
    expect(readAnswer(json({ data: { p95: '90' } }), read).groups).toEqual({ '': 90 });
    expect(readAnswer({ content: [], structuredContent: { data: { p95: 3 } } }, read).groups).toEqual({ '': 3 });
  });

  test('the first CSV table in a Markdown answer, quoted fields and all', () => {
    expect(csvRows(LOGS)).toEqual([
      { event: 'payment_failed', level: 'error', n: 41 },
      { event: 'payment_retry, slow', level: 'warn', n: 7 },
    ]);
    const read = Read.parse({ format: 'csv', value: ['n'], by: ['event'], op: 'sum' });
    expect(readAnswer(text(LOGS), read).groups).toEqual({ payment_failed: 41, 'payment_retry, slow': 7 });
  });

  test('what does not fit says where', () => {
    const read = Read.parse({ rows: ['issues'], value: ['occurrences'], op: 'sum' });
    expect(() => readAnswer(json({ issues: {} }), read)).toThrow(new ReadError('`issues` is not a list'));
    expect(() => readAnswer(json({ issues: [{ occurrences: 'many' }] }), read)).toThrow(
      /row 0's `occurrences` is not a number/,
    );
    expect(() => readAnswer(text('Query failed: invalid field'), read)).toThrow(/not JSON/);
    expect(() => readAnswer({ isError: true, content: [{ type: 'text', text: 'no access' }] }, read)).toThrow(
      /answered an error: no access/,
    );
    expect(() => readAnswer(text('no table here'), Read.parse({ format: 'csv', op: 'count' }))).toThrow(/no CSV table/);
  });

  test('a read is refused when its op lacks what it needs', () => {
    expect(Read.safeParse({ rows: ['x'], op: 'sum' }).success).toBe(false);
    expect(Read.safeParse({ value: ['x'], by: ['y'], op: 'value' }).success).toBe(false);
    expect(Read.safeParse({ op: 'count' }).success).toBe(false);
  });
});

describe('the time window', () => {
  const w = { from: 1_800_000_000, to: 1_800_000_900 };

  test('placeholders filled: ISO and epoch strings, a lone numeric placeholder as a number', () => {
    const args = {
      apl: "['logs'] | where _time between (datetime({{start}}) .. datetime({{end}}))",
      start: '{{start_ms}}',
      period: '{{minutes}}m',
      nested: [{ to: '{{end_s}}' }],
      limit: 5,
    };
    expect(fill(args, w)).toEqual({
      apl: "['logs'] | where _time between (datetime(2027-01-15T08:00:00.000Z) .. datetime(2027-01-15T08:15:00.000Z))",
      start: 1_800_000_000_000,
      period: '15m',
      nested: [{ to: 1_800_000_900 }],
      limit: 5,
    });
    expect([windowed(args), absolute(args)]).toEqual([true, true]);
    expect([windowed({ period: '{{minutes}}m' }), absolute({ period: '{{minutes}}m' })]).toEqual([true, false]);
    expect(windowed({ query: 'all time' })).toBe(false);
  });

  test('a tick reads since the last one, an hour at most', () => {
    expect(tickWindow(100, 400)).toEqual({ from: 100, to: 400 });
    expect(tickWindow(0, 10_000)).toEqual({ from: 6400, to: 10_000 });
  });
});

describe('judging against the usual', () => {
  const base = baselineOf([{ payment_failed: 48, payment_retry: 24 }, { payment_failed: 0 }], 'count');

  test('the baseline is a per-hour mean per group over the days it read', () => {
    expect(base).toEqual({ usual: { payment_failed: 1, payment_retry: 0.5 }, windows: 2 });
    expect(baselineOf([{ '': 800 }, { '': 600 }], 'value').usual).toEqual({ '': 700 });
  });

  test('ratio: factor x the usual for the window, and at least min; a new group counts against nothing', () => {
    const rule = { type: 'ratio', factor: 3, min: 5 } as const;
    const got = judge(rule, 'count', { payment_failed: 41, payment_retry: 1, brand_new: 6 }, 15, base);
    expect(got).toEqual([
      { group: 'payment_failed', value: 41, usual: 0.25, fired: true, severe: true },
      { group: 'payment_retry', value: 1, usual: 0.125, fired: false, severe: false },
      { group: 'brand_new', value: 6, usual: 0, fired: true, severe: false },
    ]);
    expect(judge(rule, 'count', { payment_failed: 4 }, 60, base)[0]?.fired).toBe(false); // under min
  });

  test('any fires only where there usually is nothing; absolute on the number itself', () => {
    expect(judge({ type: 'any' }, 'count', { payment_failed: 3, x: 1 }, 15, base).map((j) => j.fired)).toEqual([
      false,
      true,
    ]);
    expect(judge({ type: 'any' }, 'count', { x: 25 }, 15, null)[0]?.severe).toBe(true);
    expect(judge({ type: 'absolute', above: 900 }, 'value', { '': 950 }, 15, null)[0]?.fired).toBe(true);
  });
});

describe('the hand-over', () => {
  test('a monitor list, its release proposal and notes parse; too many monitors are refused', () => {
    const monitor = {
      id: 'checkout-errors',
      title: 'payment_failed events',
      server: 'logs',
      tool: 'queryDataset',
      args: { apl: '...', startTime: '{{start}}', endTime: '{{end}}' },
      read: { format: 'csv', value: ['n'], by: ['event'], op: 'sum' },
      rule: { type: 'ratio', factor: 3 },
    };
    const got = Handover.parse({
      monitors: [monitor],
      release: { kind: 'github-deployment' },
      learned: 'logs carry event=',
    });
    expect(got.monitors[0]?.rule).toEqual({ type: 'ratio', factor: 3, min: 5 });
    expect(got.release).toEqual({ kind: 'github-deployment', environment: 'production' });
    expect(
      Handover.safeParse({ monitors: Array.from({ length: 9 }, (_, i) => ({ ...monitor, id: `m${i}` })) }).success,
    ).toBe(false);
  });
});
