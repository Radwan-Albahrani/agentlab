import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { epoch, readT3, type T3 } from '@agentlab/t3/db';
import { counted, t3Db, type ItemRow, type RunRow, type ThreadRow } from '#agent-tools/src/db/t3-fixture.ts';
import { answer, busy, chatWorktrees, inflight, limited, main, worktrees } from '#agent-tools/src/t3state.ts';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 't3state-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const at = (name: string): string => join(dir, name);
// a time as T3 wrote some of its rows: whole seconds, no fraction
const stamp = (t: number): string => new Date(Math.floor(t) * 1000).toISOString().replace('.000Z', 'Z');

function thread(id: string, wt: string | null, payload: Record<string, unknown> = {}, deleted?: string): ThreadRow {
  return { thread: id, deletedAt: deleted ?? null, payload: { worktreePath: wt && `/w/${wt}`, ...payload } };
}

function read<T>(path: string, fn: (db: T3) => T): T {
  return readT3(path, fn);
}

test('busy means a run with no end time and no finished status', () => {
  const settled = t3Db(at('s.db'), {
    runs: [
      { run: 'r1', thread: 't', status: 'completed' },
      { run: 'r2', thread: 't', status: 'some_new_status', completedAt: '2026-11-04T11:48:15.816Z' },
    ],
  });
  expect(read(settled, busy)).toBe(false);
  expect(read(t3Db(at('b.db'), { runs: [{ run: 'r1', thread: 't', status: 'running' }] }), busy)).toBe(true);
});

test('inflight is every run without a finished status', () => {
  const db = t3Db(at('s.db'), {
    runs: [
      { run: 'r1', thread: 't1', status: 'running' },
      { run: 'r2', thread: 't2', status: 'completed' },
      { run: 'r3', thread: 't1', status: 'odd', completedAt: '2026-11-04T11:48:15.816Z' },
      { run: 'r4', thread: 't3', status: null }, // SQL: null is not "not in"
    ],
  });
  expect(read(db, inflight).toSorted((a, b) => a[0].localeCompare(b[0]))).toEqual([
    ['r1', 't1'],
    ['r3', 't1'],
  ]);
});

const ENDED = '2026-11-04T11:48:15.816Z';
// chat -> [status, end time] of its one run: every way T3 leaves a run
const RUNS: Record<string, [string | null, string | null]> = {
  running: ['running', null],
  queued: ['queued', null],
  waiting: ['waiting', null],
  'cancelled-open': ['cancelled', null],
  'interrupted-open': ['interrupted', null],
  'odd-open': ['some_new_status', null],
  'null-open': [null, null],
  completed: ['completed', ENDED],
  failed: ['failed', ENDED],
  'running-ended': ['running', ENDED],
};
const OPEN = new Set(['running', 'queued', 'waiting', 'cancelled-open', 'interrupted-open', 'odd-open', 'null-open']);

const runsOf = (...chats: string[]): RunRow[] =>
  chats.map((c) => ({ run: `r-${c}`, thread: c, status: RUNS[c]?.[0] ?? null, completedAt: RUNS[c]?.[1] ?? null }));

test('golden: every question on every run state', () => {
  const isBusy = new Set<string>();
  for (const chat of Object.keys(RUNS)) {
    if (read(t3Db(at(`${chat}.db`), { runs: runsOf(chat) }), busy)) isBusy.add(chat);
  }
  expect(isBusy).toEqual(new Set(['running', 'queued', 'waiting', 'odd-open'])); // no end time, no finished status
  const all = Object.keys(RUNS);
  const db = t3Db(at('all.db'), { runs: runsOf(...all), threads: all.map((c) => thread(c, c)) });
  expect(new Set(read(db, inflight).map(([, t]) => t))).toEqual(
    new Set(['running', 'queued', 'waiting', 'odd-open', 'running-ended']),
  );
  const ended = read(db, (s) => worktrees(s));
  expect(ended).toEqual(Object.fromEntries(all.map((c) => [`/w/${c}`, OPEN.has(c) ? null : 1793792895.816])));
}, 30_000); // a database per run state: slow when the host is loaded

test('worktrees say when their chats finished, in two queries', () => {
  const now = Math.floor(Date.now() / 1000);
  const old = now - 20 * 3600;
  const fresh = now - 3600;
  const db = t3Db(at('s.db'), {
    threads: [
      thread('t1', 'done', { settledAt: stamp(old) }),
      thread('t2', 'recent', { settledAt: stamp(fresh) }),
      thread('t3', 'live', { settledAt: null }),
      thread('t4', 'delegated', { settledAt: null }),
      thread('t5', 'delegated-now', { settledAt: null }),
      thread('t6', 'shared', { settledAt: stamp(old) }),
      thread('t7', 'shared', { settledAt: null }),
      thread('t8', 'shared', { settledAt: stamp(fresh) }),
      thread('t9', 'gone', { settledAt: null }, stamp(old)),
      thread('t10', 'reopened', { settledAt: stamp(old), unsettledAt: stamp(fresh) }),
      thread('t11', null),
    ],
    runs: [
      { run: 'r1', thread: 't3', status: 'running' },
      { run: 'r2', thread: 't4', completedAt: stamp(old) },
      { run: 'r3', thread: 't4', completedAt: stamp(old) },
      { run: 'r4', thread: 't5', completedAt: stamp(old) },
      { run: 'r5', thread: 't5', completedAt: stamp(fresh) },
      { run: 'r6', thread: 't7', status: 'running' },
    ],
  });
  const { db: reader, queries, close } = counted(db);
  const got = worktrees(reader);
  close();
  expect(got).toEqual({
    '/w/done': old,
    '/w/recent': fresh,
    '/w/live': null,
    '/w/delegated': old,
    '/w/delegated-now': fresh,
    '/w/shared': null, // one live chat keeps it, whichever comes first
    '/w/gone': old,
    '/w/reopened': null,
  });
  expect(queries.length).toBe(2);
});

test("a chat's worktrees include its workers and wait for every chat on them", () => {
  const old = Math.floor(Date.now() / 1000) - 3600;
  const lead = { lineage: { parentThreadId: 'lead' } };
  const db = t3Db(at('s.db'), {
    threads: [
      thread('lead', 'review', { settledAt: stamp(old) }),
      thread('w1', 'review', { settledAt: stamp(old), ...lead }), // a worker in the lead's worktree
      thread('w2', 'lane', lead),
      thread('w3', 'deep', { parentThreadId: 'w2' }), // a worker's worker (older T3's field)
      thread('other', 'lane', { settledAt: null }), // another chat still in w2's worktree
      thread('x', 'unrelated', { settledAt: stamp(old) }),
    ],
    runs: [
      { run: 'r1', thread: 'w2', completedAt: stamp(old) },
      { run: 'r2', thread: 'w3', completedAt: stamp(old) },
      { run: 'r3', thread: 'other', status: 'running' },
    ],
  });
  expect(read(db, (s) => chatWorktrees(s, 'lead'))).toEqual({ '/w/review': old, '/w/lane': null, '/w/deep': old });
  expect(read(db, (s) => chatWorktrees(s, 'nobody'))).toEqual({});
});

const POOL =
  'API Error: Server is temporarily limiting requests (not your usage limit) · No account can serve this request for ' +
  'claude-opus-5-5: all 2 accounts are at their quota or rate limit. Quota resets in 2h 37m.';
const NO_RESET = { class: 'usage_limit', message: 'Claude API rate limit reached. Try again later.', resetAt: null };

const item = (tid: string, run: string, n: number, type: string, payload: Record<string, unknown>): ItemRow => ({
  id: `${run}-${n}`,
  thread: tid,
  ordinal: n,
  type,
  payload: { runId: run, ...payload },
});

test("chats a usage limit stopped, with their reset read from the chat's words, in two queries", () => {
  const now = Date.now() / 1000;
  const stop = now - 600;
  const old = now - 2 * 86400;
  const db = t3Db(at('s.db'), {
    threads: [
      thread('pooled', 'a'),
      thread('notice', 'b'),
      thread('going', 'c'), // stopped, but someone already started it again
      thread('crashed', 'd'), // failed on something else
      thread('stale', 'e'),
      thread('archived', 'f', { archivedAt: stamp(stop) }),
    ],
    runs: [
      { run: 'p1', thread: 'pooled', status: 'completed', completedAt: stamp(stop - 60) },
      { run: 'p2', thread: 'pooled', status: 'failed', completedAt: stamp(stop) },
      { run: 'p3', thread: 'pooled', status: 'queued' }, // a worker's report T3 holds behind the paused turn
      { run: 'n1', thread: 'notice', status: 'completed', completedAt: stamp(stop) },
      { run: 'g1', thread: 'going', status: 'failed', completedAt: stamp(stop) },
      { run: 'g2', thread: 'going', status: 'running' },
      { run: 'c1', thread: 'crashed', status: 'failed', completedAt: stamp(stop) },
      { run: 's1', thread: 'stale', status: 'failed', completedAt: stamp(old) },
      { run: 'a1', thread: 'archived', status: 'failed', completedAt: stamp(stop) },
    ],
    items: [
      item('pooled', 'p2', 1, 'assistant_message', { text: POOL }),
      item('pooled', 'p2', 2, 'error', { failure: NO_RESET }),
      item('notice', 'n1', 1, 'assistant_message', { text: "You've hit your 5-hour limit · resets in 1h 5m" }),
      item('going', 'g1', 1, 'error', { failure: NO_RESET }),
      item('crashed', 'c1', 1, 'error', { failure: { class: 'provider_error', message: 'overloaded' } }),
      item('stale', 's1', 1, 'error', { failure: NO_RESET }),
      item('archived', 'a1', 1, 'error', { failure: NO_RESET }),
    ],
  });
  const { db: reader, queries, close } = counted(db);
  const got = limited(reader, now).toSorted((a, b) => a.thread.localeCompare(b.thread));
  close();
  const stopped = epoch(stamp(stop));
  expect(got).toEqual([
    { thread: 'notice', title: '', run: 'n1', stopped, resets_at: stopped + 3900 },
    { thread: 'pooled', title: '', run: 'p2', stopped, resets_at: stopped + 2 * 3600 + 37 * 60 },
  ]);
  expect(queries.length).toBe(2);
});

test('a chat paused on a usage limit keeps its worktree live for the janitor', () => {
  const stop = Date.now() / 1000 - 3 * 86400; // past the resumer's day, within the week a weekly limit can last
  const db = t3Db(at('s.db'), {
    threads: [thread('paused', 'map', { settledAt: null }), thread('ended', 'old', { settledAt: null })],
    runs: [
      { run: 'p1', thread: 'paused', status: 'failed', completedAt: stamp(stop) },
      { run: 'e1', thread: 'ended', status: 'completed', completedAt: stamp(stop) },
    ],
    items: [
      item('paused', 'p1', 1, 'error', { failure: NO_RESET }),
      item('ended', 'e1', 1, 'assistant_message', { text: 'Done: the map is merged.' }),
    ],
  });
  expect(answer('worktrees', db)).toEqual({ '/w/map': null, '/w/old': epoch(stamp(stop)) });
  expect(read(db, (s) => limited(s, Date.now() / 1000))).toEqual([]); // too old for the resumer to say continue
  expect(answer('worktrees-of', db, ['paused'])).toEqual({ '/w/map': null });
});

function capture(): { out: { stdout: (t: string) => void; stderr: (t: string) => void }; stdout: string[] } {
  const stdout: string[] = [];
  return { out: { stdout: (t) => stdout.push(t), stderr: () => undefined }, stdout };
}

test('the command answers in JSON and no database means no chats', () => {
  const missing = at('missing.sqlite');
  for (const [question, want] of [
    ['busy', false],
    ['inflight', []],
    ['worktrees', null],
    ['limited', []],
  ] as const) {
    const { out, stdout } = capture();
    expect(main([question], out, missing)).toBe(0);
    expect(JSON.parse(stdout.join(''))).toEqual(want);
  }
  const db = t3Db(at('s.db'), { runs: [{ run: 'r1', thread: 't1', status: 'running' }] });
  let c = capture();
  expect(main(['inflight'], c.out, db)).toBe(0);
  expect(JSON.parse(c.stdout.join(''))).toEqual([['r1', 't1']]);
  c = capture();
  expect(main(['busy'], c.out, db)).toBe(0);
  expect(JSON.parse(c.stdout.join(''))).toBe(true);
});

test('settled takes the stopped runs and says why each settled one is; no database means every chat is gone', () => {
  const db = t3Db(at('s.db'), {
    threads: [thread('open', null), thread('shelved', null, { archivedAt: '2026-12-01T00:00:00Z' })],
    runs: [
      { run: 'o1', thread: 'open', status: 'failed', completedAt: stamp(1_800_000_000) },
      { run: 'a1', thread: 'shelved', status: 'failed', completedAt: stamp(1_800_000_000) },
    ],
  });
  let c = capture();
  expect(main(['settled', 'o1', 'a1'], c.out, db)).toBe(0);
  expect(JSON.parse(c.stdout.join(''))).toEqual({ a1: 'archived' });
  c = capture();
  expect(main(['settled', 'o1'], c.out, at('missing.sqlite'))).toBe(0);
  expect(JSON.parse(c.stdout.join(''))).toEqual({ o1: 'deleted' });
  expect(main(['settled'], capture().out, db)).toBe(2);
  expect(main(['limited', 'x'], capture().out, db)).toBe(2);
});

test('an unreadable database or question exits non-zero and prints nothing', () => {
  const bad = at('bad.sqlite');
  writeFileSync(bad, 'not a database');
  const { out, stdout } = capture();
  expect(main(['busy'], out, bad)).toBe(1);
  expect(main(['what'], out, bad)).toBe(2);
  expect(main(['worktrees-of'], out, bad)).toBe(2); // needs the chat
  expect(main(['busy', 'x'], out, bad)).toBe(2);
  expect(stdout).toEqual([]);
});
