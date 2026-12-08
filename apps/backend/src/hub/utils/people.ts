// The people hub.db's rows are about: a person is added the first time a row of theirs is written.
import type { Db } from '../../utils/database.ts';
import { people } from './schema.ts';

export function ensurePerson(db: Pick<Db, 'insert'>, email: string): void {
  db.insert(people).values({ email }).onConflictDoNothing().run();
}
