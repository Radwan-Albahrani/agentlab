// companion.db's pulls (the open pull requests, each with its latest review): reads and writes, no rules. (The hub reads the
// same table through companions/utils/companion-db.ts, on its own read-only connection.)
import type { PullRow } from '@agentlab/platform/companion';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { pulls } from './schema.ts';
import { pullInsert } from './utils/pull-columns.ts';

export class ReviewsPullsRepository extends Context.Service<
  ReviewsPullsRepository,
  {
    // the list now: these rows, every other one gone; nothing is written when it is what was written last
    readonly replace: (rows: readonly PullRow[]) => Effect.Effect<void>;
  }
>()('agentlab/reviews/ReviewsPullsRepository', {
  make: Effect.gen(function* make() {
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

    return { replace };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
