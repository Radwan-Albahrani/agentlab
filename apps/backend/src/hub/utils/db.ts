// hub.db opened and brought up to date: Drizzle's migrations from apps/backend/drizzle/hub, after a kept copy of the database as
// it was (backups/hub-<ms>.db beside it) whenever one is pending.
import { join } from 'node:path';
import { Context } from 'effect';
import { drizzle, type SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite';
import { migrateKept, openSqlite } from '@agentlab/platform/db';

export type HubDb = SQLiteBunDatabase;

// hub.db, for the features' repositories.
export class HubDatabase extends Context.Service<HubDatabase, HubDb>()('agentlab/hub/HubDatabase') {}

export const MIGRATIONS = join(import.meta.dir, '..', '..', '..', 'drizzle', 'hub');

// <data>/hub.db: the hub's own state.
export const hubDbPath = (data: string): string => join(data, 'hub.db');

// hub.db at `path` ('' : in memory, for tests).
export function openHub(path: string, now = Date.now()): { db: HubDb; close: () => void } {
  const opened = openSqlite(path);
  migrateKept(opened, path, MIGRATIONS, now);
  return {
    db: drizzle({ client: opened.sqlite }),
    close: () => {
      opened.sqlite.close();
    },
  };
}
