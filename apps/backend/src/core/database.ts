// The one database a process works with (hub.db, runs.db, channels.db, docket.db or companion.db, by its entry), opened
// and brought up to date the same way: Drizzle on bun:sqlite, its migrations from apps/backend/drizzle/<target>, after a
// kept copy of the database as it was (backups/<name>-<ms>.db beside it, 0600) whenever one is pending.
import { migrateKept, openSqlite } from '@agentlab/platform/db';
import type { Database as Sqlite } from 'bun:sqlite';
import { drizzle, type SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite';
import { Context, Layer } from 'effect';
import { join } from 'node:path';

export type Db = SQLiteBunDatabase & { $client: Sqlite };

// A database or a transaction of it.
export type Writer = Db | Parameters<Parameters<Db['transaction']>[0]>[0];

// The database, for the features' repositories.
export class Database extends Context.Service<Database, Db>()('agentlab/Database') {
  static layer(db: Db): Layer.Layer<Database> {
    return Layer.succeed(Database, db);
  }
}

const DRIZZLE = join(import.meta.dir, '..', '..', 'drizzle');

// Each target's migrations folder.
export const MIGRATIONS = {
  hub: join(DRIZZLE, 'hub'),
  accounts: join(DRIZZLE, 'accounts'),
  channels: join(DRIZZLE, 'channels'),
  docket: join(DRIZZLE, 'docket'),
} as const;

// What a database needs done around its migrations: `before` ran on the connection first (a trigger a migration may
// rebuild is dropped), `after` when they are applied (`pending`: one ran).
export interface Hooks {
  before?: (sqlite: Sqlite) => void;
  after?: (sqlite: Sqlite, pending: boolean) => void;
}

// The database at `path` ('' : in memory, for tests), migrated. `migrations`: tests start from older ones.
export function openDatabase(
  path: string,
  migrations: string,
  now = Date.now(),
  hooks: Hooks = {},
): { db: Db; close: () => void } {
  const opened = openSqlite(path);
  hooks.before?.(opened.sqlite);
  const { pending } = migrateKept(opened, path, migrations, now);
  const db = drizzle({ client: opened.sqlite });
  hooks.after?.(opened.sqlite, pending);
  return {
    db,
    close: () => {
      opened.sqlite.close();
    },
  };
}

export interface Orphan {
  table: string;
  rowid: number;
  parent: string; // the table its missing parent would be in
}

// Rows whose parent is missing (kept from before the foreign keys): reported at each start, never deleted.
export function orphans(db: Db): Orphan[] {
  return db.$client.query('pragma foreign_key_check').all() as Orphan[];
}
