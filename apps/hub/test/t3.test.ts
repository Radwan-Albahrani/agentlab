// The phone pings and what the hub reads of T3 (hub/tests/test_hub.py Pings and T3Reads), on agent lab's own T3
// database, which it has none of otherwise.
import { epoch, readT3, type Payload } from '@agentlab/t3db';
import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { addT3, type T3Rows } from '../src/db/testing.ts';
import type { Ping } from '../src/notify/bark.ts';
import {
  failedChats,
  pausedChats,
  requestItem,
  requestItems,
  runningChats,
  T3Files,
  workerRuns,
} from '../src/notify/t3.ts';
import { Watcher } from '../src/notify/watcher.ts';
import { testHub, type TestHub } from './harness.ts';

// thread payloads as T3 writes them: started by the owner, by a tool (a worker), or a subagent of another chat
const PAYLOADS = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 't3-payloads.json'), 'utf8')) as Record<
  'user' | 'mcp' | 'subagent',
  Payload
>;

// T3's time `seconds` ago
function ago(seconds: number): string {
  return new Date(Date.now() - seconds * 1000).toISOString();
}

let t: TestHub;
let db: string;
beforeEach(() => {
  t = testHub();
  db = t.hub.t3.db('lab');
});

const add = (rows: T3Rows): void => {
  addT3(db, rows);
};

describe('pings', () => {
  let sent: Ping[];
  let watcher: Watcher;
  beforeEach(() => {
    sent = [];
    t.hub.phones.update('sara@example.com', { device_key: 'sarakey' }); // lab's owner linked her iPhone
    watcher = new Watcher(
      t.hub.t3,
      t.hub.phones,
      () => 'sara@example.com',
      (p) => {
        sent.push(p);
        return Promise.resolve();
      },
    );
    add({});
  });

  test("pings go to the agent's owner only, and nowhere without a linked phone", async () => {
    await watcher.check('lab');
    add({
      projects: [{ projectId: 'p', title: 'web' }],
      threads: [{ threadId: 't', projectId: 'p', title: 't', payload: PAYLOADS.user }],
      runs: [{ runId: 'r', threadId: 't', status: 'completed', requestedAt: ago(1200), completedAt: ago(600) }],
    });
    await watcher.check('lab');
    expect(sent.map((p) => p.person)).toEqual(['sara@example.com']); // hers, nobody else's
    sent.length = 0;
    t.hub.phones.update('sara@example.com', { device_key: '' });
    await watcher.check('lab');
    add({ runs: [{ runId: 'r2', threadId: 't', status: 'completed', requestedAt: ago(900), completedAt: ago(1) }] });
    await watcher.check('lab');
    expect(sent).toEqual([]); // no phone linked: nothing sent
  });

  test('finished chats and new requests ping once', async () => {
    const question = { requestId: 'q1', questions: [{ question: 'Which region?', options: [{ label: 'eu' }] }] };
    await watcher.check('lab'); // starts from now: no backlog
    add({
      projects: [{ projectId: 'p', title: 'web' }],
      threads: [
        { threadId: 'asks', projectId: 'p', title: 'asks', payload: PAYLOADS.user },
        { threadId: 'done', projectId: 'p', title: 'done', payload: PAYLOADS.user },
        { threadId: 'worker', projectId: 'p', title: 'worker', payload: PAYLOADS.mcp },
      ],
      runs: [
        { runId: 'r1', threadId: 'asks', status: 'completed', requestedAt: ago(120), completedAt: ago(5) },
        { runId: 'r2', threadId: 'done', status: 'completed', requestedAt: ago(1200), completedAt: ago(600) },
        { runId: 'r3', threadId: 'worker', status: 'completed', requestedAt: ago(1100), completedAt: ago(700) },
      ],
      messages: [
        {
          messageId: 'm1',
          threadId: 'asks',
          runId: 'r1',
          role: 'assistant',
          createdAt: ago(5),
          payload: { text: 'Ship it?' },
        },
        {
          messageId: 'm2',
          threadId: 'done',
          runId: 'r2',
          role: 'assistant',
          createdAt: ago(600),
          payload: { text: 'Done.' },
        },
      ],
      requests: [
        {
          runtimeRequestId: 'q1',
          threadId: 'asks',
          kind: 'user_input',
          status: 'pending',
          createdAt: ago(1),
          payload: {},
        },
      ],
      turnItems: [{ turnItemId: 'i1', threadId: 'asks', ordinal: 1, type: 'user_input_request', payload: question }],
    });
    await watcher.check('lab');
    await watcher.check('lab'); // nothing new since
    expect(sent.map((p) => [p.kind, p.body])).toEqual([
      ['reply', 'Ship it?'],
      ['done', 'Done.'],
      ['question', 'Which region?\n1️⃣ eu'],
    ]);
  });

  test('a usage-limit stop is a pause, not a failure, and sends nothing', async () => {
    const pool = 'API Error: ... all 2 accounts are at their quota or rate limit. Quota resets in 2h 37m.';
    const limit = { failure: { class: 'usage_limit', message: 'Claude API rate limit reached.', resetAt: null } };
    await watcher.check('lab');
    add({
      projects: [{ projectId: 'p', title: 'web' }],
      threads: [
        { threadId: 'paused', projectId: 'p', title: 'paused', payload: PAYLOADS.user },
        { threadId: 'broke', projectId: 'p', title: 'broke', payload: PAYLOADS.user },
      ],
      runs: [
        { runId: 'r1', threadId: 'paused', status: 'failed', requestedAt: ago(20), completedAt: ago(10) },
        { runId: 'r2', threadId: 'broke', status: 'failed', requestedAt: ago(20), completedAt: ago(10) },
      ],
      messages: [
        {
          messageId: 'm1',
          threadId: 'paused',
          runId: 'r1',
          role: 'assistant',
          createdAt: ago(10),
          payload: { text: pool },
        },
      ],
      turnItems: [
        { turnItemId: 'e1', threadId: 'paused', ordinal: 1, type: 'error', payload: { runId: 'r1', ...limit } },
        {
          turnItemId: 'e2',
          threadId: 'broke',
          ordinal: 1,
          type: 'error',
          payload: { runId: 'r2', failure: { class: 'provider_error', message: 'boom' } },
        },
      ],
    });
    await watcher.check('lab');
    expect(sent.map((p) => p.title)).toEqual(['❌ Failed · lab']); // only the real failure
    expect(watcher.jobs.get('lab')?.size ?? 0).toBe(0);
  });
});

describe('T3 reads', () => {
  // chat -> [status, ended seconds ago or null] of its one run; each has a worker twin 'w-<chat>' with the same run
  const RUNS: Record<string, [string | null, number | null]> = {
    running: ['running', null],
    queued: ['queued', null],
    waiting: ['waiting', null],
    'cancelled-open': ['cancelled', null],
    'interrupted-open': ['interrupted', null],
    'odd-open': ['some_new_status', null],
    'null-open': [null, null],
    completed: ['completed', 600],
    'completed-old': ['completed', 8 * 3600],
    failed: ['failed', 600],
    'running-ended': ['running', 600],
  };
  const OPEN = new Set(['running', 'queued', 'waiting', 'cancelled-open', 'interrupted-open', 'odd-open', 'null-open']);
  const asked = new Map<string, string>(); // when each chat's run was asked for -> the chat

  beforeEach(() => {
    const rows: Required<T3Rows> = {
      projects: [{ projectId: 'p', title: 'web' }],
      threads: [],
      runs: [],
      messages: [],
      requests: [],
      turnItems: [],
    };
    asked.clear();
    Object.entries(RUNS).forEach(([chat, [status, ended]], n) => {
      const at = ago(9 * 3600 - n);
      asked.set(at, chat);
      for (const [tid, source] of [
        [chat, PAYLOADS.user],
        [`w-${chat}`, PAYLOADS.mcp],
      ] as const) {
        rows.threads.push({ threadId: tid, projectId: 'p', title: tid, payload: source });
        rows.runs.push({
          runId: `r-${tid}`,
          threadId: tid,
          status,
          requestedAt: at,
          completedAt: ended === null ? null : ago(ended),
        });
      }
    });
    rows.threads.push(
      { threadId: 'sub', projectId: 'p', title: 'sub', payload: PAYLOADS.subagent },
      { threadId: 'gone', projectId: 'p', title: 'gone', deletedAt: ago(50), payload: PAYLOADS.user },
    );
    rows.runs.push(
      { runId: 'r-sub', threadId: 'sub', status: 'running', requestedAt: ago(100) },
      { runId: 'r-gone', threadId: 'gone', status: 'running', requestedAt: ago(100) },
    );
    rows.requests.push(
      { runtimeRequestId: 'q1', threadId: 'running', kind: 'user_input', status: 'pending', payload: {} },
      {
        runtimeRequestId: 'q2',
        threadId: 'queued',
        kind: 'user_input',
        status: 'pending',
        payload: { responseCapability: { type: 'message' } }, // T3 doesn't wait on it; counted all the same
      },
      { runtimeRequestId: 'q3', threadId: 'waiting', kind: 'user_input', status: 'answered', payload: {} },
      { runtimeRequestId: 'q4', threadId: 'gone', kind: 'user_input', status: 'pending', payload: {} },
    );
    add(rows);
  });

  test("T3's times read as epoch seconds", () => {
    expect(epoch('2026-11-15T22:54:00Z')).toBe(1794783240);
    expect(epoch('2026-11-04T11:48:15.816Z')).toBe(1793792895.816);
    expect(epoch('2026-11-04T11:48:15.816+00:00')).toBe(1793792895.816);
    expect([epoch(''), epoch(null)]).toEqual([0, 0]);
  });

  test("a request's items are objects only: a list or a string T3 left there is skipped", () => {
    add({
      turnItems: [
        { turnItemId: 'x1', threadId: 'running', ordinal: 7, type: 'user_input_request', payload: [1, 2] as never },
        { turnItemId: 'x2', threadId: 'running', ordinal: 8, type: 'user_input_request', payload: 'odd' as never },
        { turnItemId: 'x3', threadId: 'running', ordinal: 9, type: 'user_input_request', payload: { requestId: 'q1' } },
      ],
    });
    const items = readT3(db, (d) => requestItems(d, new Set(['running'])));
    expect(items.get('running')).toEqual([{ requestId: 'q1' }]);
    expect(requestItem(items.get('running') ?? [], 'q1')).toEqual({ requestId: 'q1' });
    expect(requestItem(items.get('running') ?? [], 'q2')).toEqual({});
  });

  test('live counts', () => {
    const { lastAt, ...counts } = t.hub.t3.live('lab');
    expect(typeof lastAt).toBe('number');
    expect(counts).toEqual({
      running: 3,
      background: 3,
      waiting: 2,
      done: 2,
      failed: 2,
      recovered: 0,
      limited: 0,
      resumesAt: null,
    });
  });

  test('the last activity is the newest run start or finish, a deleted chat and a subagent not counted', () => {
    // the newest runs finished 600 s ago; the deleted chat and the subagent started 100 s ago
    const last = t.hub.t3.live('lab').lastAt ?? 0;
    expect(Math.abs(Date.now() / 1000 - 600 - last)).toBeLessThan(5);
  });

  test('a chat a usage limit stopped is paused, not failed', () => {
    const resets = '2030-01-01T14:05:00Z';
    add({
      threads: [
        { threadId: 'limit', projectId: 'p', title: 'limit', payload: PAYLOADS.user },
        { threadId: 'limit-sub', projectId: 'p', title: 'limit-sub', payload: PAYLOADS.subagent },
      ],
      runs: [
        { runId: 'r-limit', threadId: 'limit', status: 'failed', requestedAt: ago(900), completedAt: ago(300) },
        { runId: 'r-limit-sub', threadId: 'limit-sub', status: 'failed', requestedAt: ago(900), completedAt: ago(300) },
      ],
      turnItems: ['limit', 'limit-sub'].map((thread, n) => ({
        turnItemId: `e${n}`,
        threadId: thread,
        ordinal: 1,
        type: 'error',
        payload: { runId: `r-${thread}`, failure: { class: 'usage_limit', resetAt: resets, message: 'Usage limit' } },
      })),
    });
    const live = t.hub.t3.live('lab');
    expect([live.failed, live.limited, live.resumesAt]).toEqual([2, 1, epoch(resets)]); // the subagent folds into its lead
  });

  test('the paused list is what the card counts: no subagent, settled chat or cancelled restart', () => {
    const resets = '2030-01-01T14:05:00Z';
    const chats: Record<string, Payload> = {
      limit: PAYLOADS.user,
      'limit-sub': PAYLOADS.subagent,
      review: PAYLOADS.mcp,
      settled: { ...PAYLOADS.user, settledOverride: 'settled' },
      cancel: PAYLOADS.user,
    };
    add({
      threads: Object.entries(chats).map(([id, payload]) => ({ threadId: id, projectId: 'p', title: id, payload })),
      runs: Object.keys(chats).map((id) => ({
        runId: `r-${id}`,
        threadId: id,
        status: 'failed',
        requestedAt: ago(900),
        completedAt: ago(300),
      })),
      turnItems: Object.keys(chats).map((thread, n) => ({
        turnItemId: `e${n}`,
        threadId: thread,
        ordinal: 1,
        type: 'error',
        payload: { runId: `r-${thread}`, failure: { class: 'usage_limit', resetAt: resets, message: 'Usage limit' } },
      })),
    });
    const threads = (list: { thread: string }[]) => list.map((c) => c.thread).toSorted();
    expect(threads(readT3(db, (d) => pausedChats(d)))).toEqual(['cancel', 'limit', 'review']);
    t.hub.t3.keepCancelled('lab', ['r-cancel']); // the owner cancelled that one's restart
    const paused = t.hub.t3.paused('lab').toSorted((a, b) => a.thread.localeCompare(b.thread));
    expect(paused.map((c) => [c.thread, c.background])).toEqual([
      ['limit', false],
      ['review', true],
    ]);
    expect(t.hub.t3.live('lab')).toMatchObject({ limited: paused.length, resumesAt: epoch(resets) });
    t.hub.t3.keepCancelled('lab', ['r-cancel', 'r-limit', 'r-review']);
    expect(t.hub.t3.paused('lab')).toEqual([]);
    expect(t.hub.t3.live('lab')).toMatchObject({ limited: 0, resumesAt: null });
  });

  test('failed chats say why and whether they worked since', () => {
    add({
      threads: [
        { threadId: 'fixed', projectId: 'p', title: 'fixed', payload: PAYLOADS.user },
        { threadId: 'again', projectId: 'p', title: 'again', payload: PAYLOADS.user },
      ],
      runs: [
        { runId: 'r-fixed', threadId: 'fixed', status: 'failed', requestedAt: ago(900), completedAt: ago(800) },
        { runId: 'r-fixed2', threadId: 'fixed', status: 'completed', requestedAt: ago(700), completedAt: ago(500) },
        { runId: 'r-again', threadId: 'again', status: 'failed', requestedAt: ago(900), completedAt: ago(400) },
        { runId: 'r-again2', threadId: 'again', status: 'running', requestedAt: ago(100) },
      ],
      turnItems: [
        {
          turnItemId: 'e-fixed',
          threadId: 'fixed',
          ordinal: 1,
          type: 'error',
          payload: { runId: 'r-fixed', failure: { class: 'auth', message: 'Your sign-in expired' } },
        },
      ],
    });
    const chats = readT3(db, (d) => failedChats(d));
    expect(chats.map((c) => [c.thread, c.since, c.background])).toEqual([
      ['again', 'working', false],
      ['failed', 'failed', false],
      ['w-failed', 'failed', true],
      ['fixed', 'recovered', false],
    ]);
    expect(chats.find((c) => c.thread === 'fixed')?.reason).toBe('Your sign-in expired');
    expect(chats.find((c) => c.thread === 'failed')?.reason).toBe('It stopped with an error.');
    expect(t.hub.t3.live('lab')).toMatchObject({ failed: 4, recovered: 1 });
  });

  test('running chats and worker runs', () => {
    const chats = new Set([...Object.keys(RUNS), ...Object.keys(RUNS).map((c) => `w-${c}`), 'sub', 'gone']);
    const [running, runs] = readT3(db, (d) => [runningChats(d, chats), workerRuns(d, new Set(['p']), ago(10 * 3600))]);
    expect(running).toEqual(new Set([...OPEN, ...[...OPEN].map((c) => `w-${c}`), 'sub', 'gone']));
    const going = Object.fromEntries(
      runs.filter((r) => asked.has(r.requestedAt)).map((r) => [asked.get(r.requestedAt) ?? '', r.going]),
    );
    const want = Object.fromEntries(
      Object.keys(RUNS).map((c) => [c, OPEN.has(c) && c !== 'cancelled-open' && c !== 'null-open']),
    );
    expect(going).toEqual(want);
    expect(runs).toHaveLength(Object.keys(RUNS).length + 1); // the workers' runs and the subagent's, not the owner's
  });
});

describe("the host agent's T3 app links", () => {
  test('come from asking it, answered behind the first look, never from its files', async () => {
    let asked = 0;
    const files = new T3Files(
      '/nonexistent/{id}',
      (id) => `/nonexistent/${id}`,
      (id) =>
        id === 'host'
          ? () => {
              asked += 1;
              return Promise.resolve({ environment: 'env-h', newest: 'chat-1' });
            }
          : null,
    );
    expect(files.newestChatLink('host')).toBe(''); // the web page until it has answered
    await Bun.sleep(0);
    expect(files.newestChatLink('host')).toBe('t3code://threads/env-h/chat-1');
    expect(files.threadLink('host', 'other')).toBe('t3code://threads/env-h/other');
    expect(asked).toBe(1); // kept for NEWEST_TTL
    expect(files.newestChatLink('lab')).toBe(''); // a container agent's files, none here
  });

  test('an agent that does not answer leaves the web page', async () => {
    const files = new T3Files(
      '/nonexistent/{id}',
      (id) => id,
      () => () => Promise.reject(new Error('down')),
    );
    expect(files.newestChatLink('host')).toBe('');
    await Bun.sleep(0);
    expect(files.newestChatLink('host')).toBe('');
  });
});
