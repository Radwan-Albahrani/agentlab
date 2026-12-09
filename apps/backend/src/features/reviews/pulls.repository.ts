// companion.db's pulls (the open pull requests, each with its latest review): reads and writes, no rules. (The hub reads the
// same table through companions/utils/companion-db.ts, on its own read-only connection.)
import type { PullRow } from '@agentlab/platform/companion';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/utils/database.ts';
import { pulls } from './schema.ts';
import { pullInsert } from './utils/pull-columns.ts';

export class PullsRepository extends Context.Service<
  PullsRepository,
  {
    // the list now: these rows, every other one gone; nothing is written when it is what was written last
    readonly replace: (rows: readonly PullRow[]) => Effect.Effect<void>;
  }
>()('agentlab/companion/reviews/PullsRepository') {
  static readonly layer = Layer.effect(
    PullsRepository,
    Effect.gen(function* make() {
      const db = yield* Database;
      let written = ''; // the list as last written

      const replace = (rows: readonly PullRow[]) =>
        Effect.sync(() => {
          const text = JSON.stringify(rows);
          if (text === written) return;
          written = text;
          db.transaction((tx) => {
            tx.delete(pulls).run();
            if (rows.length) tx.insert(pulls).values(rows.map(pullInsert)).run();
          });
        });

      return PullsRepository.of({ replace });
    }),
  );
}
