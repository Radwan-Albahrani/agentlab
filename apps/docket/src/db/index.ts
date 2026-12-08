// Opening docket.db: Drizzle on bun:sqlite, its migrations applied at start (a copy taken first when any is pending),
// and its changes feed's triggers made.
import { unwatch, watch } from '@agentlab/platform/changes';
import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { drizzle, type SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { WATCHES } from './feed.ts';
import { indexSearch, unindexSearch } from './search.ts';

export type Db = SQLiteBunDatabase & { $client: Database };

export const MIGRATIONS = join(import.meta.dir, '..', '..', 'drizzle');

function applied(sqlite: Database): number {
  const table = sqlite.query("select name from sqlite_master where type = 'table' and name = '__drizzle_migrations'");
  if (!table.get()) return 0;
  const row = sqlite.query('select count(*) as n from __drizzle_migrations').get() as { n: number } | null;
  return row?.n ?? 0;
}

// The database at `path` ('' : in memory, for tests), migrated. Before a pending migration of an existing database,
// a copy goes to <dir>/backups/docket-<time>.db (0600, like the database). `migrations`: tests start from older ones.
export function openDb(path: string, now = Date.now(), migrations = MIGRATIONS): Db {
  if (path) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const existed = path !== '' && existsSync(path);
  const sqlite = new Database(path || ':memory:', { create: true, strict: true });
  if (path) chmodSync(path, 0o600);
  sqlite.run('pragma journal_mode = wal');
  sqlite.run('pragma foreign_keys = on');
  sqlite.run('pragma busy_timeout = 5000');
  const pending = readMigrationFiles({ migrationsFolder: migrations }).length > applied(sqlite);
  if (existed && pending) {
    const dir = join(dirname(path), 'backups');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const copy = join(dir, `docket-${now}.db`);
    sqlite.query('vacuum into ?').run(copy);
    chmodSync(copy, 0o600);
  }
  const db = drizzle({ client: sqlite });
  // a migration may rebuild or alter a watched table: the feed's and the search index's triggers are made again after
  unwatch(sqlite);
  unindexSearch(sqlite);
  // a rebuilt table is dropped and made again: with foreign keys on, dropping it would delete the rows pointing at it
  sqlite.run('pragma foreign_keys = off');
  migrate(db, { migrationsFolder: migrations });
  sqlite.run('pragma foreign_keys = on');
  if (migrations === MIGRATIONS) {
    // an older schema (a test's) has tables these don't know
    watch(sqlite, WATCHES);
    indexSearch(sqlite, pending);
  }
  return db;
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
