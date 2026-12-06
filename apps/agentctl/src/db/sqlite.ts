// Consistent copies of live SQLite databases for backups: VACUUM INTO from a read-only connection, waiting a while for a
// writer's lock before it gives up.
import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';

// A consistent copy of `src` at `dst` (which must not exist yet); throws when it can't be made within busyS.
export function vacuumInto(src: string, dst: string, busyS: number): void {
  const db = new Database(src, { readonly: true });
  try {
    db.run(`PRAGMA busy_timeout = ${Math.round(busyS * 1000)}`);
    db.run('VACUUM INTO ?', [dst]);
  } finally {
    db.close();
  }
}

// The T3 chats a companion's tasks ran in, from its companion.db (read-only, live); none before it has tasks.
export function companionThreads(path: string): string[] {
  if (!existsSync(path)) return [];
  const db = new Database(path, { readonly: true });
  try {
    db.run('PRAGMA busy_timeout = 10000');
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tasks'").get()) return [];
    return db
      .query("SELECT DISTINCT thread AS t FROM tasks WHERE thread != '' ORDER BY thread")
      .all()
      .map((row) => (row as { t: string }).t);
  } finally {
    db.close();
  }
}

// The values of one column of a table, for checks and tests.
export function columnValues(path: string, table: string, column: string): unknown[] {
  const db = new Database(path, { readonly: true });
  try {
    return db
      .query(`SELECT "${column}" AS v FROM "${table}"`)
      .all()
      .map((row) => (row as { v: unknown }).v);
  } finally {
    db.close();
  }
}

// A small database with one table of integers, for tests.
export function makeDatabase(path: string, table: string, values: number[]): void {
  const db = new Database(path, { create: true });
  try {
    db.run(`CREATE TABLE "${table}" (x INTEGER)`);
    const insert = db.prepare(`INSERT INTO "${table}" (x) VALUES (?)`);
    for (const v of values) insert.run(v);
  } finally {
    db.close();
  }
}

// A writer mid-transaction on such a database, holding its lock, for tests; -> what rolls it back and lets go.
export function holdLock(path: string, table: string): () => void {
  const db = new Database(path);
  db.run('BEGIN EXCLUSIVE');
  db.run(`INSERT INTO "${table}" (x) VALUES (2)`);
  return () => {
    db.run('ROLLBACK');
    db.close();
  };
}
