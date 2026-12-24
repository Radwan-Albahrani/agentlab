// runs.db's added repositories: reads and writes only.
import { asc, eq } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { repoAdds } from './schema.ts';

export type RepoAddRow = typeof repoAdds.$inferSelect;

export class ReposRepository extends Context.Service<
  ReposRepository,
  {
    readonly all: () => Effect.Effect<RepoAddRow[]>; // oldest first
    readonly put: (row: RepoAddRow) => Effect.Effect<void>;
    readonly set: (repo: string, change: Pick<RepoAddRow, 'state' | 'why'>) => Effect.Effect<void>;
  }
>()('agentlab/repos/ReposRepository') {
  static readonly make = Effect.gen(function* make() {
    const db = yield* Database;
    return {
      all: () => Effect.sync(() => db.select().from(repoAdds).orderBy(asc(repoAdds.atMs), asc(repoAdds.repo)).all()),
      put: (row: RepoAddRow) =>
        Effect.sync(
          () => void db.insert(repoAdds).values(row).onConflictDoUpdate({ target: repoAdds.repo, set: row }).run(),
        ),
      set: (repo: string, change: Pick<RepoAddRow, 'state' | 'why'>) =>
        Effect.sync(() => void db.update(repoAdds).set(change).where(eq(repoAdds.repo, repo)).run()),
    };
  });

  static readonly layer = Layer.effect(this, this.make);
}
