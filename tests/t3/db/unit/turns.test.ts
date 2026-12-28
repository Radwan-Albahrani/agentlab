// A chat's turn as T3's database shows it: which run is the newest and when it was asked and ended, and the message
// ids that landed.
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stamp } from '#packages/t3/src/db/index.ts';
import { readSync } from '#tests/support/t3/read.ts';
import { landed, readTurn } from '#packages/t3/src/db/turns.ts';

const DDL = `
create table orchestration_v2_projection_threads (thread_id text primary key, project_id text, title text,
  runtime_mode text, created_at text, updated_at text, deleted_at text, payload_json text not null);
create table orchestration_v2_projection_runs (run_id text primary key, thread_id text not null, status text,
  requested_at text, completed_at text, payload_json text);
create table orchestration_v2_projection_messages (message_id text primary key, thread_id text not null, run_id text,
  role text, streaming integer, created_at text, payload_json text not null);
create table orchestration_v2_projection_turn_items (turn_item_id text primary key, thread_id text not null,
  run_id text, ordinal integer, type text, status text, payload_json text not null);
create table orchestration_v2_projection_subagents (subagent_id text primary key, thread_id text not null,
  child_thread_id text, origin text not null, status text not null, started_at text, completed_at text,
  payload_json text);
create table orchestration_v2_projection_provider_threads (provider_thread_id text primary key, thread_id text,
  payload_json text not null);
create table orchestration_v2_projection_runtime_requests (runtime_request_id text primary key, thread_id text not null,
  kind text, status text, created_at text, payload_json text not null);
create table scheduled_tasks (task_id text primary key, thread_id text, enabled integer, title text, next_run_at text);
create table peer_environment_links (environment_id text primary key, last_reached_at text, last_error text);
`;

const START = 1_800_000_000; // the running T3 server's start
let dir = '';
let path = '';

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 't3db-turns-'));
  path = join(dir, 'statev2.sqlite');
  const db = new Database(path);
  db.run(DDL);
  const chat = db.prepare(
    "insert into orchestration_v2_projection_threads (thread_id, project_id, title, payload_json) values (?, 'p', ?, ?)",
  );
  const run = db.prepare('insert into orchestration_v2_projection_runs values (?, ?, ?, ?, ?, ?)');
  const said = db.prepare('insert into orchestration_v2_projection_messages values (?, ?, null, ?, 0, ?, ?)');
  for (const id of ['cut', 'stopped', 'queued-cancel', 'going', 'typed', 'archived']) {
    chat.run(id, id, JSON.stringify(id === 'archived' ? { archivedAt: stamp(START) } : {}));
  }
  run.run('c1', 'cut', 'interrupted', stamp(START - 600), stamp(START - 5), '{}');
  run.run('s1', 'stopped', 'interrupted', stamp(START + 600), stamp(START + 900), '{}');
  // a turn cut by the restart, then a queued message T3 cancelled at once, asked earlier: the cut still shows (#189)
  run.run('q1', 'queued-cancel', 'interrupted', stamp(START - 600), stamp(START - 4), '{}');
  run.run('q2', 'queued-cancel', 'cancelled', stamp(START - 700), stamp(START - 700), '{}');
  run.run('g1', 'going', 'completed', stamp(START - 600), stamp(START - 500), '{}');
  run.run('g2', 'going', 'running', stamp(START + 10), null, '{}');
  run.run('t1', 'typed', 'completed', stamp(START + 10), stamp(START + 20), JSON.stringify({ userMessageId: 'u1' }));
  said.run('u1', 'typed', 'user', stamp(START + 10), JSON.stringify({ text: 'go on', createdBy: 'user' }));
  said.run('docket-k1', 'typed', 'user', stamp(START + 30), JSON.stringify({ text: 'reminder', createdBy: 'agent' }));
  // planners that ended their turn while a helper works: a T3 child, a Claude subagent, and one whose helper just ended
  const kid = db.prepare(
    'insert into orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, payload_json) values (?, ?, ?, ?, ?)',
  );
  for (const lead of ['delegating', 'sub-lead', 'waking', 'told', 'stopped-lead']) {
    chat.run(lead, lead, '{}');
    const status = lead === 'stopped-lead' ? 'interrupted' : 'completed';
    run.run(`${lead}-run`, lead, status, stamp(START + 100), stamp(START + 200), '{}');
  }
  const child = (id: string, lead: string) =>
    kid.run(id, 'p', id, stamp(START + 190), JSON.stringify({ lineage: { parentThreadId: lead } }));
  child('task-going', 'delegating');
  run.run('k1', 'task-going', 'running', stamp(START + 150), null, '{}');
  child('native-thread:aaaaaaaaaaaa1111', 'sub-lead');
  child('task-ended', 'waking');
  run.run('k2', 'task-ended', 'completed', stamp(START + 150), stamp(START + 300), '{}');
  child('native-thread:bbbbbbbbbbbb2222', 'told');
  said.run('r1', 'told', 'user', stamp(START + 195), JSON.stringify({ text: 'agent bbbbbbbbbbbb2222 reports' }));
  child('native-thread:cccccccccccc3333', 'stopped-lead');
  // helpers whose own turn is over: one that waits on its checks (T3 has no result yet), one that is done
  const helper = db.prepare(
    "insert into orchestration_v2_projection_subagents (subagent_id, thread_id, child_thread_id, origin, status) values (?, ?, ?, 'app_owned', ?)",
  );
  // a helper on a linked machine has no chat here, only T3's task
  const remote = db.prepare(
    "insert into orchestration_v2_projection_subagents values (?, ?, null, 'app_owned', ?, ?, ?, ?)",
  );
  for (const [lead, status, ended] of [
    ['remote-runs', 'running', null],
    ['remote-ended', 'completed', stamp(START + 300)],
  ] as const) {
    chat.run(lead, lead, '{}');
    run.run(`${lead}-run`, lead, 'completed', stamp(START + 100), stamp(START + 200), '{}');
    remote.run(
      `r-${lead}`,
      lead,
      status,
      stamp(START + 110),
      ended,
      JSON.stringify({ remoteChild: { threadId: `far-${lead}` } }),
    );
  }
  for (const [lead, status] of [
    ['helper-waits', 'running'],
    ['helper-done', 'completed'],
  ] as const) {
    chat.run(lead, lead, '{}');
    run.run(`${lead}-run`, lead, 'completed', stamp(START + 100), stamp(START + 200), '{}');
    child(`task-${lead}`, lead);
    run.run(`${lead}-kid`, `task-${lead}`, 'completed', stamp(START + 110), stamp(START + 150), '{}');
    helper.run(`h-${lead}`, lead, `task-${lead}`, status);
  }
  // chats that ended their turn at START + 200 with something in the background, or just after it
  const left = db.prepare('insert into orchestration_v2_projection_provider_threads values (?, ?, ?)');
  for (const [id, pendingBackgroundTasks, updated] of [
    ['checks', [{ taskId: 'b1', awaited: true }], 200],
    ['server', [{ taskId: 'b2', awaited: false }], 200],
    ['done', [], 30_000],
    ['nothing', undefined, 200],
  ] as const) {
    chat.run(id, id, '{}');
    run.run(`${id}-run`, id, 'completed', stamp(START + 100), stamp(START + 200), '{}');
    left.run(`p-${id}`, id, JSON.stringify({ pendingBackgroundTasks, updatedAt: stamp(START + updated) }));
  }
  db.close();
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('a chat’s turn', () => {
  const turn = (thread: string) => readSync(path, (db) => readTurn(db, thread));

  test('a lead whose helper still works shows going, until its report reaches it or it is woken', () => {
    const going = (thread: string, at: number) =>
      readSync(path, (db) => readTurn(db, thread, START + at)).going.map((g) => g.thread);
    expect(going('delegating', 400)).toEqual(['task-going']);
    expect(going('sub-lead', 400)).toEqual(['native-thread:aaaaaaaaaaaa1111']);
    expect(going('sub-lead', 30 * 60_000)).toEqual([]); // silent too long
    expect(going('waking', 320)).toEqual(['task-ended']);
    expect(going('waking', 90_000)).toEqual([]);
    expect(going('told', 400)).toEqual([]);
    expect(going('helper-waits', 30 * 60_000)).toEqual(['task-helper-waits']); // between two turns of its own
    expect(going('helper-done', 400)).toEqual([]);
    expect(going('stopped-lead', 400)).toEqual([]); // its owner's stop stands
    expect(going('remote-runs', 30 * 60_000)).toEqual(['far-remote-runs']);
    expect(going('remote-runs', 4 * 60 * 60_000)).toEqual([]); // its machine went away
    expect(going('remote-ended', 320)).toEqual(['far-remote-ended']); // about to wake the lead
    expect(going('remote-ended', 90_000)).toEqual([]);
  });

  test('a turn that ended with a command in the background awaits it, and the moment after it is done', () => {
    const awaiting = (thread: string, at: number) =>
      readSync(path, (db) => readTurn(db, thread, START + at)).waiting?.kind === 'background';
    expect(awaiting('checks', 30 * 60_000)).toBe(true);
    expect(awaiting('server', 400)).toBe(false); // one it doesn't wait on
    expect(awaiting('done', 31_000)).toBe(true); // T3 is waking the chat
    expect(awaiting('done', 120_000)).toBe(false);
    expect(awaiting('nothing', 400)).toBe(false);
  });

  test('its newest run, with when it was asked for and when it ended', () => {
    expect(turn('cut')).toMatchObject({
      ran: true,
      run: 'c1',
      status: 'interrupted',
      requested: START - 600,
      ended: START - 5,
      limit: false,
    });
    expect(turn('stopped')).toMatchObject({ run: 's1', status: 'interrupted', requested: START + 600 });
  });

  test('the newest run is the one that ended last: a queued message cancelled early never hides a cut', () => {
    expect(turn('queued-cancel')).toMatchObject({ run: 'q1', status: 'interrupted' });
  });

  test('a run going shows going; the owner typing it in T3 says so; an archived chat is gone', () => {
    expect(turn('going')).toMatchObject({ run: 'g2', going: [{ thread: 'going', status: 'running' }] });
    expect(turn('typed')).toMatchObject({ status: 'completed', byOwner: true, activity: START + 30 });
    expect(turn('archived')).toMatchObject({ ran: false, run: '', gone: 'archived' });
  });

  test('a message sent with an id of ours shows once it landed', () => {
    expect(readSync(path, (db) => landed(db, ['docket-k1', 'docket-k2']))).toEqual(new Set(['docket-k1']));
  });
});
