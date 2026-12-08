// channels.db opened and brought up to date: Drizzle's migrations from apps/backend/drizzle/channels, after a kept copy of the
// database as it was (backups/channels-<ms>.db beside it) whenever one is pending.
import { join } from 'node:path';
import { Context } from 'effect';
import { drizzle, type SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite';
import { migrateKept, openSqlite } from '@agentlab/platform/db';
import { orphansOf } from './orphans.ts';

export type ChannelsDb = SQLiteBunDatabase;

// channels.db, for the features' repositories.
export class ChannelsDatabase extends Context.Service<ChannelsDatabase, ChannelsDb>()(
  'agentlab/channels/ChannelsDatabase',
) {}

export const MIGRATIONS = join(import.meta.dir, '..', '..', '..', 'drizzle', 'channels');

// channels.db at `path` ('' : in memory, for tests); `migrations`: tests start from older ones.
export function openChannels(
  path: string,
  migrations = MIGRATIONS,
  now = Date.now(),
): { db: ChannelsDb; orphans: string[]; close: () => void } {
  const opened = openSqlite(path);
  const orphans = orphansOf(opened.sqlite);
  migrateKept(opened, path, migrations, now);
  const db = drizzle({ client: opened.sqlite });
  return {
    db,
    orphans,
    close: () => {
      opened.sqlite.close();
    },
  };
}
