// The people table, and the names in Linear of those who connected a board with their own key.
import { eq, sql } from 'drizzle-orm';
import { Effect, Context, Layer } from 'effect';
import { boardLinear } from '@/features/boards/index.ts';
import { people } from './docket.schema.ts';
import { Docket } from '@/entry/docket/base.ts';

export type PersonRow = typeof people.$inferSelect;

export interface PeopleStore {
  emails(): string[];
  handles(): string[];
  insert(row: PersonRow): void;
  byEmail(email: string): PersonRow | undefined;
  byHandle(handle: string): PersonRow | undefined;
  update(email: string, set: Pick<PersonRow, 'handle' | 'name' | 'handleSet'>): void;
  linearNames(email: string): string[]; // their own name in Linear, from each board connected with their key
}

export class PeopleRepository extends Context.Service<PeopleRepository, PeopleStore>()('docket/PeopleRepository') {
  static readonly layer = Layer.effect(
    PeopleRepository,
    Effect.map(Docket, ({ db }) => ({
      emails: () =>
        db
          .select({ email: people.email })
          .from(people)
          .all()
          .map((r) => r.email),
      handles: () =>
        db
          .select({ handle: people.handle })
          .from(people)
          .all()
          .map((r) => r.handle),
      insert: (row) => {
        db.insert(people).values(row).run();
      },
      byEmail: (email) => db.select().from(people).where(eq(people.email, email)).get(),
      byHandle: (handle) => db.select().from(people).where(eq(people.handle, handle)).get(),
      update: (email, set) => {
        db.update(people).set(set).where(eq(people.email, email)).run();
      },
      linearNames: (email) =>
        db
          .select({ name: boardLinear.meName })
          .from(boardLinear)
          .where(sql`lower(${boardLinear.keyBy}) = ${email}`)
          .all()
          .map((r) => r.name.trim()),
    })),
  );
}
