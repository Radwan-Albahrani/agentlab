// A companion's config.db brought to the current schema, with the copies kept before the hub first changes it.
import type { Database } from 'bun:sqlite';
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
