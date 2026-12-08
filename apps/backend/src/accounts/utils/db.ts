// runs.db opened and brought up to date: Drizzle's migrations from apps/backend/drizzle/accounts, after a kept copy of the
// database as it was (backups/runs-<ms>.db beside it) whenever one is pending.
import { join } from 'node:path';
import { Context } from 'effect';
import { drizzle, type SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite';
import { migrateKept, openSqlite } from '@agentlab/platform/db';

export type RunsDb = SQLiteBunDatabase;

// runs.db, for the features' repositories.
export class RunsDatabase extends Context.Service<RunsDatabase, RunsDb>()('agentlab/accounts/RunsDatabase') {}

export const MIGRATIONS = join(import.meta.dir, '..', '..', '..', 'drizzle', 'accounts');

export function openRuns(path: string, migrations = MIGRATIONS, now = Date.now()): { db: RunsDb; close: () => void } {
  const opened = openSqlite(path);
  migrateKept(opened, path, migrations, now);
  const db = drizzle({ client: opened.sqlite });
  return {
    db,
    close: () => {
      opened.sqlite.close();
    },
  };
}
