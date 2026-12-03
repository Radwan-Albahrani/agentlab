// Tests: T3's chats table as T3 makes it, with the chats a test describes.
import { Database } from 'bun:sqlite';

export interface FixtureThread {
  id: string;
  updated: string;
  deleted: string | null;
  createdBy: string;
}

export function writeThreads(path: string, threads: FixtureThread[]): void {
  const db = new Database(path, { create: true });
  try {
    db.run(`create table orchestration_v2_projection_threads (thread_id text primary key, project_id text, title text,
      created_at text, updated_at text, deleted_at text, payload_json text not null)`);
    const add = db.prepare('insert into orchestration_v2_projection_threads values (?, ?, ?, ?, ?, ?, ?)');
    for (const t of threads)
      add.run(t.id, 'p', t.id, null, t.updated, t.deleted, JSON.stringify({ createdBy: t.createdBy }));
  } finally {
    db.close();
  }
}
