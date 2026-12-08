// Tests only: a T3 database with T3's own tables and the rows a test gives, and a reader that counts its queries.
import { Database } from 'bun:sqlite';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import type { T3 } from '@agentlab/t3/db';

const DDL = `
create table if not exists projection_projects (project_id text primary key, title text, workspace_root text,
  deleted_at text);
create table if not exists orchestration_v2_projection_threads (thread_id text primary key, project_id text,
  title text, runtime_mode text, created_at text, updated_at text, deleted_at text, payload_json text not null);
create table if not exists orchestration_v2_projection_runs (run_id text primary key, thread_id text not null,
  status text, requested_at text, completed_at text);
create table if not exists orchestration_v2_projection_messages (message_id text primary key,
  thread_id text not null, run_id text, role text, streaming integer, created_at text, payload_json text not null);
create table if not exists orchestration_v2_projection_runtime_requests (runtime_request_id text primary key,
  thread_id text not null, kind text, status text, created_at text, payload_json text not null);
create table if not exists orchestration_v2_projection_turn_items (turn_item_id text primary key,
  thread_id text not null, run_id text, ordinal integer, type text, status text, payload_json text not null);
`;

export interface RunRow {
  run: string;
  thread: string;
  status?: string | null;
  completedAt?: string | null;
}

export interface ThreadRow {
  thread: string;
  title?: string | null;
  deletedAt?: string | null;
  payload?: Record<string, unknown>;
}

export interface ItemRow {
  id: string;
  thread: string;
  ordinal: number;
  type: string;
  payload: Record<string, unknown>;
}

export interface Rows {
  runs?: RunRow[];
  threads?: ThreadRow[];
  items?: ItemRow[];
}

// Creates (or adds to) a T3 database at `path`; -> its path.
export function t3Db(path: string, rows: Rows = {}): string {
  const db = new Database(path, { create: true });
  try {
    db.run(DDL);
    const run = db.prepare('insert into orchestration_v2_projection_runs values (?, ?, ?, ?, ?)');
    for (const r of rows.runs ?? []) run.run(r.run, r.thread, r.status ?? null, null, r.completedAt ?? null);
    const thread = db.prepare(
      'insert into orchestration_v2_projection_threads (thread_id, project_id, title, deleted_at, payload_json) values (?, ?, ?, ?, ?)',
    );
    for (const t of rows.threads ?? []) {
      thread.run(t.thread, 'p', t.title ?? null, t.deletedAt ?? null, JSON.stringify(t.payload ?? {}));
    }
    const item = db.prepare(
      'insert into orchestration_v2_projection_turn_items (turn_item_id, thread_id, ordinal, type, payload_json) values (?, ?, ?, ?, ?)',
    );
    for (const i of rows.items ?? []) item.run(i.id, i.thread, i.ordinal, i.type, JSON.stringify(i.payload));
  } finally {
    db.close();
  }
  return path;
}

// Changes the given columns of every run, or of those with status `where`.
export function setRuns(path: string, values: { status?: string; completedAt?: string }, where?: string): void {
  const db = new Database(path);
  try {
    for (const [column, value] of [
      ['status', values.status],
      ['completed_at', values.completedAt],
    ] as const) {
      if (value === undefined) continue;
      if (where === undefined) db.run(`update orchestration_v2_projection_runs set ${column} = ?`, [value]);
      else db.run(`update orchestration_v2_projection_runs set ${column} = ? where status = ?`, [value, where]);
    }
  } finally {
    db.close();
  }
}

// A read-only reader of `path` that records every SQL statement it sends.
export function counted(path: string): { db: T3; queries: string[]; close: () => void } {
  const queries: string[] = [];
  const client = new Database(path, { readonly: true });
  const db = drizzle({
    client,
    logger: {
      logQuery: (query: string) => {
        queries.push(query);
      },
    },
  });
  return {
    db,
    queries,
    close: () => {
      client.close();
    },
  };
}
