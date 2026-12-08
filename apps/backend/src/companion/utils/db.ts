// companion.db as a service: the one connection the companion opened (and migrated) at start.
import { Context, Layer } from 'effect';
import type { SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite';

export class CompanionDb extends Context.Service<CompanionDb, SQLiteBunDatabase>()('agentlab/companion/CompanionDb') {
  static layer(db: SQLiteBunDatabase): Layer.Layer<CompanionDb> {
    return Layer.succeed(CompanionDb, db);
  }
}
