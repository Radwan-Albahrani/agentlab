// Databases for the hub's tests and throwaway instance, made as their owners make them: a companion.db with the Python
// companion's schema, and T3's statev2.sqlite with T3's own DDL and the chats a test describes.
import { Database } from 'bun:sqlite';
import { COMPANION_MIGRATIONS, items, tasks, thread } from '@agentlab/platform/companion';
import { Message, Project, Request, Run, Thread, TurnItem } from '@agentlab/t3/db';
import { drizzle, type SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// An open database and its Drizzle handle; close() when done.
export interface Opened {
  db: SQLiteBunDatabase;
  close: () => void;
}

// A companion.db with the Python companion's schema (the baseline migration is that schema, applied as SQL).
export function emptyCompanionDb(path: string): Opened {
  mkdirSync(dirname(path), { recursive: true });
  const client = new Database(path, { create: true });
  for (const statement of (COMPANION_MIGRATIONS[0]?.sql ?? '').split('--> statement-breakpoint')) {
    if (statement.trim()) client.run(statement);
  }
  return {
    db: drizzle({ client }),
    close: () => {
      client.close();
    },
  };
}

// `n` done tasks newer than `now` in a companion.db, each with ten ledger items and ten thread lines of a long
// message; their ids, newest first.
export function addBusyTasks(path: string, n: number, now: number, iso: (at: number) => string): string[] {
  const said = 'A long message about the release, the incident and what comes next. '.repeat(6);
  const ids = Array.from({ length: n }, (_, i) => `C0BUSY:${i}.5`);
  const client = new Database(path);
  const db = drizzle({ client });
  try {
    db.transaction((tx) => {
      ids.forEach((id, i) => {
        tx.insert(tasks)
          .values({
            id,
            title: id,
            kind: 'task',
            status: 'done',
            party: 'owner',
            phase: 'answered',
            updated: now,
            started: iso(now + 1000 - i),
          })
          .run();
        for (let s = 1; s <= 10; s++) {
          tx.insert(items)
            .values({
              id: `${id}#${s}`,
              task: id,
              seq: s,
              kind: 'in',
              state: 'received',
              at: now + s,
              data: { text: said },
            })
            .run();
        }
        for (let s = 0; s < 10; s++) {
          tx.insert(thread)
            .values({ id: `${id}|${s}`, task: id, at: now + s, data: { text: said } as never })
            .run();
        }
      });
    });
  } finally {
    client.close();
  }
  return ids;
}

// Every row a query answers, as arrays of values, read-only: what a test reads back from a database the hub wrote.
export function rowsOf(path: string, query: string): unknown[][] {
  const client = new Database(path, { readonly: true });
  try {
    return client.query(query).values();
  } finally {
    client.close();
  }
}

// A companion.db from a bot older than the hub's tables: one task, in a table with five of its columns.
export function olderCompanionDb(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const client = new Database(path, { create: true });
  client.run('create table tasks (id text primary key, title text, status text, started text, updated real)');
  client.run("insert into tasks (id, title, status, started) values ('t1', 'An old task', 'done', '2026-01-01')");
  client.close();
}

// T3's own DDL for the tables the hub reads (more columns than it uses), as T3 makes them.
export const T3_DDL = `
create table projection_projects (project_id text primary key, title text, workspace_root text, deleted_at text);
create table orchestration_v2_projection_threads (thread_id text primary key, project_id text, title text,
  runtime_mode text, created_at text, updated_at text, deleted_at text, payload_json text not null);
create table orchestration_v2_projection_runs (run_id text primary key, thread_id text not null, status text,
  requested_at text, completed_at text, payload_json text);
create table orchestration_v2_projection_messages (message_id text primary key, thread_id text not null, run_id text,
  role text, streaming integer, created_at text, payload_json text not null);
create table orchestration_v2_projection_runtime_requests (runtime_request_id text primary key, thread_id text not null,
  kind text, status text, created_at text, payload_json text not null);
create table orchestration_v2_projection_turn_items (turn_item_id text primary key, thread_id text not null,
  run_id text, ordinal integer, type text, status text, payload_json text not null);
`;

export function emptyT3(path: string): Opened {
  mkdirSync(dirname(path), { recursive: true });
  const client = new Database(path, { create: true });
  client.run(T3_DDL);
  return {
    db: drizzle({ client }),
    close: () => {
      client.close();
    },
  };
}

// Rows of T3's tables as a test describes them, any of each.
export interface T3Rows {
  projects?: (typeof Project.$inferInsert)[];
  threads?: (typeof Thread.$inferInsert)[];
  runs?: (typeof Run.$inferInsert)[];
  messages?: (typeof Message.$inferInsert)[];
  requests?: (typeof Request.$inferInsert)[];
  turnItems?: (typeof TurnItem.$inferInsert)[];
}

// Adds rows to the agent's T3 database, made with T3's DDL when it isn't there yet.
export function addT3(path: string, rows: T3Rows): void {
  if (!existsSync(path)) emptyT3(path).close();
  const client = new Database(path);
  const db = drizzle({ client });
  try {
    for (const r of rows.projects ?? []) db.insert(Project).values(r).run();
    for (const r of rows.threads ?? []) db.insert(Thread).values(r).run();
    for (const r of rows.runs ?? []) db.insert(Run).values(r).run();
    for (const r of rows.messages ?? []) db.insert(Message).values(r).run();
    for (const r of rows.requests ?? []) db.insert(Request).values(r).run();
    for (const r of rows.turnItems ?? []) db.insert(TurnItem).values(r).run();
  } finally {
    client.close();
  }
}

// One chat: its row's payload as T3 writes it (who started it, its lead when a subagent), its runs (status, requested
// and completed as T3's times), and a request it waits on ('' none).
export interface Chat {
  thread: string;
  title: string;
  project: string;
  payload: Record<string, unknown>;
  runs: { status: string; requested: string; completed: string | null }[];
  request: string;
  requestAt: string;
  updated: string;
}

export function writeChats(path: string, chats: readonly Chat[]): void {
  const t3 = emptyT3(path);
  const db = t3.db;
  try {
    for (const p of new Set(chats.map((c) => c.project))) db.insert(Project).values({ projectId: p, title: p }).run();
    for (const c of chats) {
      db.insert(Thread)
        .values({ threadId: c.thread, projectId: c.project, title: c.title, updatedAt: c.updated, payload: c.payload })
        .run();
      c.runs.forEach((r, n) => {
        db.insert(Run)
          .values({
            runId: `${c.thread}-${n}`,
            threadId: c.thread,
            status: r.status,
            requestedAt: r.requested,
            completedAt: r.completed,
          })
          .run();
      });
      if (c.request) {
        db.insert(Request)
          .values({
            runtimeRequestId: `${c.thread}-q`,
            threadId: c.thread,
            kind: c.request,
            status: 'pending',
            createdAt: c.requestAt,
            payload: {},
          })
          .run();
      }
    }
  } finally {
    t3.close();
  }
}
