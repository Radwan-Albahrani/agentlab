// companion.db's polls: reads and writes, no rules. (The hub reads the same table through companions/utils/companion-db.ts,
// on its own read-only connection.)
import type { PollRow } from '@agentlab/platform/companion';
import { sql } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/utils/database.ts';
import { polls } from './schema.ts';
import { pollInsert } from './utils/columns.ts';

export class PostsRepository extends Context.Service<
  PostsRepository,
  {
    // each poll, written when it differs from what was written last
    readonly polls: (rows: readonly PollRow[]) => Effect.Effect<void>;
  }
>()('agentlab/companion/posts/PostsRepository') {
  static readonly layer = Layer.effect(
    PostsRepository,
    Effect.gen(function* make() {
      const db = yield* Database;
      const written = new Map<string, string>(); // poll id -> its JSON last written

      const write = (rows: readonly PollRow[]) =>
        Effect.sync(() => {
          const changed = rows.filter((p) => written.get(p.id) !== JSON.stringify(p));
          if (!changed.length) return;
          const at = Date.now() / 1000;
          db.insert(polls)
            .values(changed.map((p) => pollInsert(p, at)))
            .onConflictDoUpdate({
              target: polls.id,
              set: {
                task: sql`excluded.task`,
                open: sql`excluded.open`,
                closes: sql`excluded.closes`,
                updated: sql`excluded.updated`,
                closed: sql`excluded.closed`,
                question: sql`excluded.question`,
                channel: sql`excluded.channel`,
                link: sql`excluded.link`,
                multiple: sql`excluded.multiple`,
                options: sql`excluded.options`,
              },
            })
            .run();
          for (const p of changed) written.set(p.id, JSON.stringify(p));
        });

      return PostsRepository.of({ polls: write });
    }),
  );
}
