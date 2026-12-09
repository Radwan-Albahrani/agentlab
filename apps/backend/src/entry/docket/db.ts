// Opening docket.db: the database the targets share, with its changes feed's triggers and its search index made after
// the migrations.
import { unwatch, watch } from '@agentlab/platform/changes';
import { indexSearch, unindexSearch } from '../../features/issues/index.ts';
import { MIGRATIONS, openDatabase, type Db } from '../../utils/database.ts';
import { WATCHES } from '../../utils/feed.ts';

// The database at `path` ('' : in memory, for tests), migrated. `migrations`: tests start from older ones.
export function openDb(path: string, now = Date.now(), migrations = MIGRATIONS.docket): Db {
  return openDatabase(path, migrations, now, {
    // a migration may rebuild or alter a watched table: the feed's and the search index's triggers are made again after
    before: (sqlite) => {
      unwatch(sqlite);
      unindexSearch(sqlite);
    },
    after: (sqlite, pending) => {
      // an older schema (a test's) has tables these don't know
      if (migrations !== MIGRATIONS.docket) return;
      watch(sqlite, WATCHES);
      indexSearch(sqlite, pending);
    },
  }).db;
}
