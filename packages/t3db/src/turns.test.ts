// A chat's turn as T3's database shows it: how its newest run ended (a restart's cut, or someone's stop, which is
// final), which run is the newest, and the message ids that landed.
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readT3, stamp } from './index.ts';
import { endedBy, endedHow, landed, readTurn, RESTART_CUT_S } from './turns.ts';

const DDL = `
create table orchestration_v2_projection_threads (thread_id text primary key, project_id text, title text,
  runtime_mode text, created_at text, updated_at text, deleted_at text, payload_json text not null);
create table orchestration_v2_projection_runs (run_id text primary key, thread_id text not null, status text,
  requested_at text, completed_at text, payload_json text);
create table orchestration_v2_projection_messages (message_id text primary key, thread_id text not null, run_id text,
  role text, streaming integer, created_at text, payload_json text not null);
create table orchestration_v2_projection_turn_items (turn_item_id text primary key, thread_id text not null,
  run_id text, ordinal integer, type text, status text, payload_json text not null);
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
  db.close();
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('how a run ended', () => {
  const run = (status: string, requested: number, ended: number) => ({ status, requested, ended });

  test('cancelled or interrupted around a restart, having been asked before it, is a cut', () => {
    expect(endedHow(run('interrupted', START - 600, START - 5), START)).toBe('restart_cut');
    expect(endedHow(run('cancelled', START - 600, START + RESTART_CUT_S), START)).toBe('restart_cut');
  });

  test('anything else cancelled or interrupted is someone’s stop: past the window, asked after the start, or no start known', () => {
    expect(endedHow(run('interrupted', START - 600, START + RESTART_CUT_S + 1), START)).toBe('owner_stopped');
    expect(endedHow(run('interrupted', START - 600, START - RESTART_CUT_S - 1), START)).toBe('owner_stopped');
    expect(endedHow(run('interrupted', START + 1, START + 30), START)).toBe('owner_stopped');
    expect(endedHow(run('interrupted', START - 600, START - 5), 0)).toBe('owner_stopped');
  });

  test('completed is finished, failed is failed, unless a usage limit stopped it', () => {
    expect(endedHow(run('completed', 1, 2), START)).toBe('finished');
    expect(endedHow(run('failed', 1, 2), START)).toBe('failed');
    expect(endedHow(run('completed', 1, 2), START, true)).toBe('limit');
    expect(endedHow(run('rolled_back', 1, 2), START)).toBe('failed');
  });
});

describe('who ended a turn', () => {
  const stop = (ended: number) => ({ state: 'owner_stopped' as const, ended });

  test('a stop after T3’s start and under RESTART_CUT_S ago is unsure; later, or with no start known, the owner', () => {
    expect(endedBy(stop(START + 10), START, START + 11)).toBe('unsure');
    expect(endedBy(stop(START + 10), START, START + 10 + RESTART_CUT_S)).toBe('owner');
    expect(endedBy(stop(START + 10), 0, START + 11)).toBe('owner');
    expect(endedBy(stop(START - 10), START, START + 1)).toBe('owner');
  });

  test('a restart’s cut is the restart; a turn that settled any other way finished', () => {
    expect(endedBy({ state: 'restart_cut', ended: START + 5 }, START, START + 6)).toBe('restart');
    expect(endedBy({ state: 'finished', ended: START + 5 }, START, START + 6)).toBe('finished');
    expect(endedBy({ state: 'limit', ended: START + 5 }, START, START + 6)).toBe('finished');
  });
});

describe('a chat’s turn', () => {
  const turn = (thread: string) => readT3(path, (db) => readTurn(db, thread, START));

  test('cut by the restart, or stopped by its owner later', () => {
    expect(turn('cut')).toMatchObject({ state: 'restart_cut', run: 'c1' });
    expect(turn('stopped')).toMatchObject({ state: 'owner_stopped', run: 's1' });
  });

  test('the newest run is the one that ended last: a queued message cancelled early never hides a cut', () => {
    expect(turn('queued-cancel')).toMatchObject({ state: 'restart_cut', run: 'q1' });
  });

  test('a run going is running; the owner typing it in T3 says so; an archived chat is gone', () => {
    expect(turn('going')).toMatchObject({
      state: 'running',
      run: 'g2',
      going: [{ thread: 'going', status: 'running' }],
    });
    expect(turn('typed')).toMatchObject({ state: 'finished', byOwner: true, activity: START + 30 });
    expect(turn('archived')).toMatchObject({ state: 'none', gone: 'archived' });
  });

  test('a message sent with an id of ours shows once it landed', () => {
    expect(readT3(path, (db) => landed(db, ['docket-k1', 'docket-k2']))).toEqual(new Set(['docket-k1']));
  });
});
