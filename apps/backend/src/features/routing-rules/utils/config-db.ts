// A companion's config.db brought to the current schema, with the copies kept before the hub first changes it.
import { Database } from 'bun:sqlite';
import { CONFIG_MIGRATIONS, routingRules } from '@agentlab/platform/companion';
import { eq } from 'drizzle-orm';
import { drizzle, type SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

// The tables the stored config has (a Python hub made them one by one, as it needed each).
export function tablesOf(client: Database): Set<string> {
  const rows = client.query("select name from sqlite_master where type = 'table'").all() as { name: string }[];
  return new Set(rows.map((r) => r.name));
}

// positions stay 0..n-1
export function renumber(db: SQLiteBunDatabase, ids: string[]): void {
  ids.forEach((id, n) => {
    db.update(routingRules).set({ position: n }).where(eq(routingRules.id, id)).run();
  });
}

// config.db read-only; `fallback` when it isn't there yet (nothing set) or can't be read now. Kept in SQLite's rollback
// journal (not WAL): a WAL file made by the hub (root) can't be opened read-only by the companion.
export function reading<T>(path: string, fallback: T, read: (db: SQLiteBunDatabase, tables: Set<string>) => T): T {
  if (!existsSync(path)) return fallback;
  let client: Database | undefined;
  try {
    client = new Database(path, { readonly: true });
    client.run('pragma busy_timeout = 3000');
    return read(drizzle({ client }), tablesOf(client));
  } catch {
    return fallback;
  } finally {
    client?.close();
  }
}

// config.db for writing: made (or brought to the current schema, a copy of the Python hub's file kept first), the
// write one transaction.
export function writing<T>(dir: string, write: (db: SQLiteBunDatabase) => T): T {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'config.db');
  const existed = existsSync(path);
  const client = new Database(path, { create: true });
  try {
    const db = upgraded(client, existed, dir);
    let out: { value: T } | undefined;
    db.transaction((tx) => {
      out = { value: write(tx) };
    });
    if (!out) throw new Error('config.db: the write did not run');
    return out.value;
  } finally {
    client.close();
  }
}

// A config.db brought to the current schema, a Python hub's file copied first.
export function upgraded(client: Database, existed: boolean, dir: string): SQLiteBunDatabase {
  client.run('pragma busy_timeout = 3000');
  client.run('pragma journal_mode = delete');
  if (existed && !tablesOf(client).has('__drizzle_migrations')) backup(client, dir);
  const db = drizzle({ client });
  migrate(db, CONFIG_MIGRATIONS);
  return db;
}

// A copy of the Python hub's config.db before the TypeScript hub first changes it: <dir>/.pre-ts-hub/<step>/config.db.
// Not the companion's own .pre-ts: a folder the hub (root) made there would keep the companion from adding to it.
function backup(client: Database, dir: string): void {
  keepCopy(client, join(dir, '.pre-ts-hub', CONFIG_MIGRATIONS[0]?.name ?? 'baseline'));
}

// A copy of config.db as it is, kept at <folder>/config.db (never replaced once there).
export function keepCopy(client: Database, folder: string): void {
  const target = join(folder, 'config.db');
  if (existsSync(target)) return;
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  client.run(`vacuum into '${target.replaceAll("'", "''")}'`);
}
