// Tests only: databases as other programs leave them. T3's (its own tables, empty, for a test to add rows to) and a
// Python companion's companion.db (its store rows, read as they are).
import { Database } from 'bun:sqlite';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export { Database as T3Database };

// T3's own DDL for the tables the companion reads (as packages/t3/src/db's tests make them).
const DDL = `
create table projection_projects (project_id text primary key, title text, workspace_root text, deleted_at text);
create table orchestration_v2_projection_threads (thread_id text primary key, project_id text, title text,
  runtime_mode text, created_at text, updated_at text, deleted_at text, payload_json text not null);
create table orchestration_v2_projection_runs (run_id text primary key, thread_id text not null, status text,
  requested_at text, completed_at text);
create table orchestration_v2_projection_messages (message_id text primary key, thread_id text not null, run_id text,
  role text, streaming integer, created_at text, payload_json text not null);
create table orchestration_v2_projection_runtime_requests (runtime_request_id text primary key, thread_id text not null,
  kind text, status text, created_at text, payload_json text not null);
create table orchestration_v2_projection_turn_items (turn_item_id text primary key, thread_id text not null,
  run_id text, ordinal integer, type text, status text, payload_json text not null);
`;

// An empty T3 database at `path` (any earlier one there removed first).
export function t3Fixture(path: string): Database {
  dropT3Fixture(path);
  const db = new Database(path);
  db.run(DDL);
  return db;
}

export function dropT3Fixture(path: string): void {
  for (const end of ['', '-wal', '-shm']) rmSync(path + end, { force: true });
}

// The store rows of a Python companion's companion.db, parsed; read from a copy, as opening a WAL database leaves its
// -shm and -wal files beside it.
export function pythonStoreRows(path: string): Record<string, unknown> {
  const dir = mkdtempSync(join(tmpdir(), 'companion-rows-'));
  cpSync(path, join(dir, 'companion.db'));
  const db = new Database(join(dir, 'companion.db'), { readonly: true });
  try {
    const rows = db.query('select key, value from store').all() as { key: string; value: string }[];
    return Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value) as unknown]));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
