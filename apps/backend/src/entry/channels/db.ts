// channels.db opened for the person's channels service: the database the targets share, and what an old channels.db leaves
// behind (listed before its migration runs, as the log says each).
import { orphansOf } from '../../features/channels/index.ts';
import { MIGRATIONS, openDatabase, type Db } from '../../utils/database.ts';

// channels.db at `path` ('' : in memory, for tests); `migrations`: tests start from older ones.
export function openChannels(
  path: string,
  migrations = MIGRATIONS.channels,
  now = Date.now(),
): { db: Db; orphans: string[]; close: () => void } {
  let orphans: string[] = [];
  const opened = openDatabase(path, migrations, now, {
    before: (sqlite) => {
      orphans = orphansOf(sqlite);
    },
  });
  return { ...opened, orphans };
}
