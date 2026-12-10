// channels.db opened for the person's channels service: the database the targets share, and what an old channels.db leaves
// behind (listed before its migration runs, as the log says each).
import { Effect } from 'effect';
import { MIGRATIONS, openDatabase, type Db } from '@/core/database.ts';
import { orphansOf } from '@/core/migrate/channels-orphans.ts';

// channels.db at `path` ('' : in memory, for tests); `migrations`: tests start from older ones.
export function openChannels(
  path: string,
  migrations = MIGRATIONS.channels,
  now = Date.now(),
): { db: Db; orphans: string[]; close: () => void } {
  let orphans: string[] = [];
  const opened = openDatabase(path, migrations, now, {
    before: (sqlite) => {
      orphans = Effect.runSync(orphansOf(sqlite));
    },
  });
  return { ...opened, orphans };
}
