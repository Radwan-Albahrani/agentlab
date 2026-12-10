// Opening docket.db: the database the targets share, with its changes feed's triggers and its search index made after
// the migrations.
import { unwatch, watch } from '@agentlab/platform/changes';
import { MIGRATIONS, openDatabase, type Db } from '@/core/database.ts';
import { WATCHES } from '@/core/utils/feed.ts';
import { IssuesRepository } from '@/features/issues/index.ts';

// The database at `path` ('' : in memory, for tests), migrated. `migrations`: tests start from older ones.
export function openDb(path: string, now = Date.now(), migrations = MIGRATIONS.docket): Db {
  return openDatabase(path, migrations, now, {
    // a migration may rebuild or alter a watched table: the feed's and the search index's triggers are made again after
    before: (sqlite) => {
      unwatch(sqlite);
      IssuesRepository.unindexSearch(sqlite);
    },
    after: (sqlite, pending) => {
      // an older schema (a test's) has tables these don't know
      if (migrations !== MIGRATIONS.docket) return;
      watch(sqlite, WATCHES);
      IssuesRepository.indexSearch(sqlite, pending);
    },
  }).db;
}
