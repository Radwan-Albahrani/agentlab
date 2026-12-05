// runs.db opened and brought up to date: Drizzle's migrations from apps/accounts/drizzle, in a transaction, after a
// copy of the database as it was (VACUUM INTO) when it already existed.
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { drizzle, type SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';

export * from './schema.ts';

export type RunsDb = SQLiteBunDatabase;

export const MIGRATIONS = join(import.meta.dir, '..', '..', 'drizzle');

export function openRuns(path: string, migrations = MIGRATIONS): { db: RunsDb; close: () => void } {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const existed = existsSync(path);
  const client = new Database(path, { create: true });
  client.run('pragma journal_mode = wal');
  client.run('pragma busy_timeout = 5000');
  if (existed) {
    const backup = `${path}.before-start`;
    rmSync(backup, { force: true });
    client.run(`vacuum into '${backup.replaceAll("'", "''")}'`);
  }
  const db = drizzle({ client });
  migrate(db, { migrationsFolder: migrations });
  return {
    db,
    close: () => {
      client.close();
    },
  };
}
