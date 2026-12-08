// Opening docket.db: Drizzle on bun:sqlite, its migrations applied at start (a copy taken first when any is pending),
// and its changes feed's triggers made.
import { unwatch, watch } from '@agentlab/platform/changes';
import { migrateKept, openSqlite } from '@agentlab/platform/db';
import type { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { drizzle, type SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite';
import { WATCHES } from './feed.ts';
import { indexSearch, unindexSearch } from './search.ts';

export type Db = SQLiteBunDatabase & { $client: Database };

// A database or a transaction of it.
export type Writer = Db | Parameters<Parameters<Db['transaction']>[0]>[0];

export const MIGRATIONS = join(import.meta.dir, '..', '..', '..', 'drizzle', 'docket');

// The database at `path` ('' : in memory, for tests), migrated. Before a pending migration of an existing database,
// a copy goes to <dir>/backups/docket-<time>.db (0600, like the database). `migrations`: tests start from older ones.
export function openDb(path: string, now = Date.now(), migrations = MIGRATIONS): Db {
  const opened = openSqlite(path);
  const { sqlite } = opened;
  // a migration may rebuild or alter a watched table: the feed's and the search index's triggers are made again after
  unwatch(sqlite);
  unindexSearch(sqlite);
  const { pending } = migrateKept(opened, path, migrations, now);
  const db = drizzle({ client: sqlite });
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
