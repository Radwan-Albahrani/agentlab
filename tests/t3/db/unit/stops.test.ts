// Which chats the agent's waits see as stopped by what clears by itself: a usage limit, a busy model, a sign-in.
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { passing } from '#packages/core/src/passing.ts';
import { stamp } from '#packages/t3/src/db/index.ts';
import { limited, stops } from '#packages/t3/src/db/stopped.ts';
import { readSync } from '#tests/support/t3/read.ts';

const DDL = `
create table orchestration_v2_projection_threads (thread_id text primary key, project_id text, title text,
  runtime_mode text, created_at text, updated_at text, deleted_at text, payload_json text not null);
create table orchestration_v2_projection_runs (run_id text primary key, thread_id text not null, status text,
  requested_at text, completed_at text, payload_json text not null default '{}');
create table orchestration_v2_projection_turn_items (turn_item_id text primary key, thread_id text not null,
  run_id text, ordinal integer, type text, status text, payload_json text not null);
`;

const STOP = 1_800_000_000_000;
const CUT = 'API Error: Connection dropped (ECONNRESET). Check the gateway set in ANTHROPIC_BASE_URL, then try again.';
let dir = '';
let path = '';

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 't3db-stops-'));
  path = join(dir, 'statev2.sqlite');
  const db = new Database(path);
  db.run(DDL);
  const chat = db.prepare(
    'insert into orchestration_v2_projection_threads (thread_id, project_id, title, created_at, updated_at, deleted_at, payload_json) values (?, ?, ?, ?, ?, ?, ?)',
  );
  const run = db.prepare("insert into orchestration_v2_projection_runs values (?, ?, ?, ?, ?, '{}')");
  const item = db.prepare('insert into orchestration_v2_projection_turn_items values (?, ?, ?, 1, ?, ?, ?)');
  const stopped = (id: string, error: string, payload: Record<string, unknown> = {}, status = 'failed') => {
    chat.run(id, 'p', id, null, null, null, JSON.stringify(payload));
    run.run(`r-${id}`, id, status, stamp(STOP - 60_000), stamp(STOP));
    item.run(`i-${id}`, id, `r-${id}`, 'error', 'done', JSON.stringify({ runId: `r-${id}`, title: error }));
  };
  stopped('busy', 'API Error: 529 Overloaded');
  stopped('signed-out', 'Failed to authenticate. Please run claude auth login');
  stopped('broken', 'the tool crashed');
  stopped('helper', 'API Error: 529 Overloaded', { lineage: { parentThreadId: 'lead' } });
  stopped('archived', 'API Error: 529 Overloaded', { archivedAt: stamp(STOP) });
  stopped('by-hand', 'API Error: 529 Overloaded', {}, 'interrupted');
  stopped('cut', CUT);
  stopped('cut-helper', CUT, { lineage: { parentThreadId: 'cut' } });
  stopped('cut-orphan', CUT, { lineage: { parentThreadId: 'gone' } });
  db.close();
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

test('a busy model and an expired sign-in stop a chat; a real failure, a helper, a chat archived or stopped by hand do not', () => {
  const all = readSync(path, (db) => stops(db, STOP + 1000));
  expect(Object.fromEntries(all.map((s) => [s.thread, s.why]))).toEqual({
    busy: 'retry',
    'signed-out': 'signin',
    cut: 'offline',
  });
  expect(readSync(path, (db) => limited(db, STOP + 1000))).toEqual([]);
});

test('a turn a lost connection cut is offline, and names the helpers the same cut stopped', () => {
  const all = readSync(path, (db) => stops(db, STOP + 1000));
  expect(all.find((s) => s.thread === 'cut')?.helpers).toEqual(['“cut-helper” (thread cut-helper)']);
  expect(passing(CUT)).toBe('retry');
});

test('an error says whether it passes by itself, a sign-in before a busy model', () => {
  expect(passing('429 Too Many Requests')).toBe('retry');
  expect(passing('Selected model is at capacity')).toBe('retry');
  expect(passing('not logged in (connection reset)')).toBe('signin');
  expect(passing('TypeError: x is not a function')).toBeNull();
});
