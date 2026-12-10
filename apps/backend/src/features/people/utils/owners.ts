// A person is added to hub.db the first time a row of theirs is written; a caller inside a transaction passes its handle.
import type { Db } from '@/utils/database.ts';
import { rowOwners } from '@/features/people/schema.ts';

export function ensurePerson(db: Pick<Db, 'insert'>, email: string): void {
  db.insert(rowOwners).values({ email }).onConflictDoNothing().run();
}
