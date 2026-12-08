import { fresh } from '../../support/harness.ts';
import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import { T3Database as Database } from '#companion/src/db/fixtures.ts';
import { epoch, stamp } from '@agentlab/t3/db';
import * as t3 from '#companion/src/t3.ts';
import { noT3Rows, t3Rows } from '../../support/helpers-tasks.ts';

const LEAD = 'mcp:lead';
const QA = 'thread:provider:claudeAgent:native-thread:provider-thread%3Apending%253Aordinal%253A1%3Aadd228bb765d441b2';
const T3_CHILD = 'thread:delegated-task:command%3Amcp%3Adelegate-task%3Ae3a054a1';
const PARENT = { lineage: { parentThreadId: LEAD } };

let db: Database;

beforeEach(async () => {
  await fresh();
  t3.forgetOpenRuns();
  db = t3Rows();
});
afterEach(() => {
  db.close();
  noT3Rows();
  setSystemTime();
  mock.restore();
});

function thread(id: string, title: string, updated: string | null, payload: unknown): void {
  db.run(
    'insert into orchestration_v2_projection_threads (thread_id, title, updated_at, payload_json) values (?, ?, ?, ?)',
    [id, title, updated, JSON.stringify(payload)],
  );
}

function run(
  n: number | string,
  tid: string,
  status: string | null,
  requested: string | null,
  completed: string | null,
) {
  db.run('insert into orchestration_v2_projection_runs values (?, ?, ?, ?, ?)', [
    `r${n}`,
    tid,
    status,
    requested,
    completed,
  ]);
}

function message(id: string, tid: string, role: string, at: string, payload: unknown): void {
  db.run(
    `insert into orchestration_v2_projection_messages (message_id, thread_id, role, streaming, created_at, payload_json)
     values (?, ?, ?, 0, ?, ?)`,
    [id, tid, role, at, JSON.stringify(payload)],
  );
}

// conftest's chat fixture: a lead with a Claude subagent (QA) and a T3 child that finished.
function chat(): void {
  setSystemTime(new Date('2026-11-15T22:54:00Z'));
  thread(LEAD, 'Review', '2026-11-15T22:54:00Z', {});
  thread(QA, 'QA', '2026-11-15T22:53:50Z', PARENT);
  thread(T3_CHILD, 'Lane', '2026-11-15T22:50:00Z', PARENT);
  run(1, T3_CHILD, 'completed', '2026-11-15T22:40:00Z', '2026-11-15T22:50:00Z');
}

function running(): Record<string, boolean> {
  return Object.fromEntries(t3.snapshot(LEAD, '9999').workers.map(([, title, r]) => [title ?? '', r]));
}

test('a Claude subagent works until its report reaches the lead', () => {
  // it has no T3 runs, so only the lead hearing back (by its agent id) ends it; the review must not end before
  chat();
  expect(running()).toEqual({ QA: true, Lane: false });
  const report = 'This agent\'s report was delivered to you as a message from "add228bb765d441b2".';
  message('m1', LEAD, 'user', '2026-11-15T22:56:16Z', { text: report });
  expect(running()).toEqual({ QA: false, Lane: false });
});

test('a subagent silent for twenty minutes counts as gone', () => {
  chat();
  setSystemTime(new Date('2026-11-15T23:14:00Z'));
  expect(running()['QA']).toBe(false);
});

test('a child run cut off by a restart is reported until resumed', () => {
  chat();
  run(2, T3_CHILD, 'interrupted', '2026-11-15T22:41:00Z', '2026-11-15T22:52:00Z');
  expect(t3.snapshot(LEAD, '9999').interrupted_at).toBe('2026-11-15T22:52:00Z');
  run(3, T3_CHILD, 'running', '2026-11-15T22:53:00Z', null); // T3 resumed it
  expect(t3.snapshot(LEAD, '9999').interrupted_at).toBeNull();
});

test('a digest tells the quick model what the chat is doing', () => {
  chat();
  const steps: [string, string, unknown, string][] = [
    [LEAD, 'reasoning', { text: 'I am checking the sweep tests' }, 'completed'],
    [LEAD, 'command_execution', { input: 'bun test sweep' }, 'failed'],
    [LEAD, 'assistant_message', { text: 'Fixing the failing sweep test now.' }, 'completed'],
    [T3_CHILD, 'assistant_message', { text: 'Lane done: no findings.' }, 'completed'],
  ];
  steps.forEach(([tid, type, payload, status], i) => {
    const columns = 'turn_item_id, thread_id, ordinal, type, status, payload_json';
    db.run(`insert into orchestration_v2_projection_turn_items (${columns}) values (?, ?, ?, ?, ?, ?)`, [
      `i${i + 1}`,
      tid,
      i + 1,
      type,
      status,
      JSON.stringify(payload),
    ]);
  });
  const d = t3.digest(LEAD);
  expect(d.indexOf('reasoning: I am checking')).toBeLessThan(d.indexOf('command execution (failed): bun test sweep'));
  expect(d).toContain('Worker "Lane": finished; last: assistant message: Lane done: no findings.');
});

test('open questions and errors are read from their rows', () => {
  chat();
  db.run(
    `insert into orchestration_v2_projection_runtime_requests (runtime_request_id, thread_id, kind, status, payload_json)
     values ('q1', ?, 'user_input', 'pending', '{}')`,
    [LEAD],
  );
  db.run(
    `insert into orchestration_v2_projection_turn_items (turn_item_id, thread_id, type, ordinal, payload_json)
     values ('e1', ?, 'error', 9, '{"message": "capacity"}')`,
    [LEAD],
  );
  expect(t3.waitingQuestion(LEAD)).toBe(true);
  expect(t3.runError(LEAD)).toBe('{"message":"capacity"}');
  db.run(
    `update orchestration_v2_projection_runtime_requests set payload_json = ? where runtime_request_id = 'q1'`,
    [JSON.stringify({ responseCapability: { type: 'message' } })], // answered by any message
  );
  expect(t3.waitingQuestion(LEAD)).toBe(false);
});

const ENDED = '2026-11-04T11:48:15.816Z';
// chat -> [status, end time] of its one run: every way T3 leaves a run, read the same before and after a refactor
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

test('golden: a run with no end time is running whatever its status', () => {
  thread('lead', 'lead', null, {});
  for (const [c, [status, ended]] of Object.entries(RUNS)) {
    thread(c, c, null, { lineage: { parentThreadId: 'lead' } });
    run(`-${c}`, c, status, `${c} asked`, ended);
  }
  // an open run comes first as the chat's latest, even before a later finished one
  thread('both', 'both', null, {});
  run('b1', 'both', 'cancelled', null, '2026-11-04T12:00:00.000Z');
  run('b2', 'both', 'queued', null, null);
  const chats = Object.keys(RUNS);
  const open = (fn: (c: string) => boolean) => new Set(chats.filter(fn));
  expect(open((c) => t3.snapshot(c, '9999').running)).toEqual(OPEN);
  expect(open((c) => t3.busy(c))).toEqual(OPEN);
  expect(open((c) => t3.hasOpenRun(c))).toEqual(OPEN);
  expect(Object.fromEntries(chats.map((c) => [c, t3.openRunSince(c)]))).toEqual(
    Object.fromEntries(chats.map((c) => [c, OPEN.has(c) ? `${c} asked` : null])),
  );
  expect(Object.fromEntries(t3.snapshot('lead', '9999').workers.map(([w, , r]) => [w, r]))).toEqual(
    Object.fromEntries(chats.map((c) => [c, OPEN.has(c)])),
  );
  expect(t3.hasOpenRun('lead')).toBe(true); // through its workers
  const last = t3.snapshot('both', '9999');
  expect([last.last_status, last.last_done]).toEqual(['queued', null]);
  const done = t3.snapshot('completed', '9999');
  expect([done.running, done.last_status, done.last_done]).toEqual([false, 'completed', ENDED]);
});

test("golden: T3 times read as epoch seconds and now is written in T3's format", () => {
  expect(epoch('2026-11-15T22:54:00Z')).toBe(1794783240);
  expect(epoch(ENDED)).toBe(epoch('2026-11-04T11:48:15.816+00:00'));
  expect(epoch(ENDED)).toBe(1793792895.816);
  expect(epoch('')).toBe(0);
  expect(epoch(null)).toBe(0);
  const now = stamp();
  expect(now).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  expect(Math.abs(epoch(now) - Date.now() / 1000)).toBeLessThan(2);
});

test('reading a chat costs the same queries however many workers it has', () => {
  chat();
  const spies = [spyOn(Database.prototype, 'prepare'), spyOn(Database.prototype, 'query')];
  const queries = (fn: () => unknown): number => {
    for (const s of spies) s.mockClear();
    fn();
    return spies.reduce((n, s) => n + s.mock.calls.length, 0);
  };
  const few = [queries(() => t3.snapshot(LEAD, '9999')), queries(() => t3.digest(LEAD))];
  for (let n = 0; n < 4; n++) thread(`w${n}`, `Worker ${n}`, '2026-11-15T22:50:00Z', PARENT);
  expect([queries(() => t3.snapshot(LEAD, '9999')), queries(() => t3.digest(LEAD))]).toEqual(few); // none per worker
  expect(few[0]).toBeGreaterThan(0);
});

test("a send T3 holds until the chat's step ends comes back queued from the agent's bridge", async () => {
  const sent: unknown[] = [];
  const agent = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : input.toString();
    sent.push([url, new Headers(init?.headers).get('x-agent-key'), init?.body]);
    return Promise.resolve(Response.json({ ok: true, delivery: 'queued' }));
  };
  t3.useFetch(agent as typeof fetch);
  try {
    expect(await t3.send('T1', 'and the tests too')).toEqual({ ok: true, delivery: 'queued' });
    expect(sent).toEqual([
      ['http://agent-agent:8790/api/t3/send', 'key', JSON.stringify({ thread: 'T1', message: 'and the tests too' })],
    ]);
  } finally {
    t3.useFetch(undefined);
  }
});

test("a chat the agent's bridge says isn't this companion's comes back refused; any other failure doesn't", async () => {
  let status = 403;
  const agent = (_input: string | URL | Request, _init?: RequestInit): Promise<Response> =>
    Promise.resolve(Response.json({ error: 'not a chat this companion started' }, { status }));
  t3.useFetch(agent as typeof fetch);
  try {
    expect(await t3.send('T1', 'hi')).toMatchObject({ ok: false, refused: true });
    expect(await t3.stop('T1')).toMatchObject({ ok: false, refused: true });
    status = 502;
    expect(await t3.send('T1', 'hi')).not.toHaveProperty('refused');
  } finally {
    t3.useFetch(undefined);
  }
});

test('a usage-limit wait is closed once its chat is settled in T3 or the owner cancelled its restart', async () => {
  mock.restore(); // the harness's pauseClosed stands in for this one
  thread('settled', 'Settled review', null, { settledOverride: 'settled' });
  thread('waiting', 'Waiting review', null, {});
  run('s', 'settled', 'failed', '2026-11-15T20:00:00Z', '2026-11-15T20:10:00Z');
  run('w', 'waiting', 'failed', '2026-11-15T20:00:00Z', '2026-11-15T20:10:00Z');
  let cancelled: string[] = [];
  const asked: string[] = [];
  const agent = (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    asked.push(typeof init?.body === 'string' ? init.body : '');
    return Promise.resolve(Response.json({ cancelled }));
  };
  t3.useFetch(agent as typeof fetch);
  try {
    expect(await t3.pauseClosed('settled')).toBe('marked settled in T3');
    expect(await t3.pauseClosed('waiting')).toBe('');
    cancelled = ['rw'];
    expect(await t3.pauseClosed('waiting')).toBe('its restart was cancelled');
    expect(asked).toEqual([JSON.stringify({ thread: 'waiting' }), JSON.stringify({ thread: 'waiting' })]);
  } finally {
    t3.useFetch(undefined);
  }
});
