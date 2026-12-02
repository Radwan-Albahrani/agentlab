// Databases for the hub's tests and throwaway instance, made as their owners make them: a companion.db with the Python
// companion's schema, and T3's statev2.sqlite with T3's own DDL and the chats a test describes.
import { Database } from 'bun:sqlite';
import { COMPANION_MIGRATIONS } from '@agentlab/companion-store';
import { Project, Request, Run, Thread } from '@agentlab/t3db';
import { drizzle, type SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite';
import { mkdirSync } from 'node:fs';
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

// T3's own DDL for the tables the hub reads (more columns than it uses), as T3 makes them.
export const T3_DDL = `
create table projection_projects (project_id text primary key, title text, workspace_root text, deleted_at text);
create table orchestration_v2_projection_threads (thread_id text primary key, project_id text, title text,
  created_at text, updated_at text, deleted_at text, payload_json text not null);
create table orchestration_v2_projection_runs (run_id text primary key, thread_id text not null, status text,
  requested_at text, completed_at text);
create table orchestration_v2_projection_messages (message_id text primary key, thread_id text not null, run_id text,
  role text, streaming integer, created_at text, payload_json text not null);
create table orchestration_v2_projection_runtime_requests (runtime_request_id text primary key, thread_id text not null,
  kind text, status text, created_at text, payload_json text not null);
create table orchestration_v2_projection_turn_items (turn_item_id text primary key, thread_id text not null,
  ordinal integer, type text, status text, payload_json text not null);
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
