// mention_runs: reads and writes only.
import { and, desc, eq } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { mentionRuns } from '../../db/schema.ts';
import { Docket } from '../../docket.ts';

export type MentionRow = typeof mentionRuns.$inferSelect;

export interface MentionsStore {
  insert(row: MentionRow): void;
  get(id: string): MentionRow | undefined;
  save(id: string, patch: Partial<MentionRow>): void;
  // the last run a person asked in a thread
  lastAsked(issue: string, root: string, by: string): MentionRow | undefined;
  // an issue's runs, the oldest first
  ofIssue(issue: string): MentionRow[];
}

export class MentionsRepository extends Context.Service<MentionsRepository, MentionsStore>()(
  'docket/MentionsRepository',
) {
  static readonly layer = Layer.effect(
    MentionsRepository,
    Effect.map(Docket, ({ db }) => ({
      insert: (row) => {
        db.insert(mentionRuns).values(row).run();
      },
      get: (id) => db.select().from(mentionRuns).where(eq(mentionRuns.id, id)).get(),
      save: (id, patch) => {
        db.update(mentionRuns).set(patch).where(eq(mentionRuns.id, id)).run();
      },
      lastAsked: (issue, root, by) =>
        db
          .select()
          .from(mentionRuns)
          .where(and(eq(mentionRuns.issue, issue), eq(mentionRuns.root, root), eq(mentionRuns.by, by)))
          .orderBy(desc(mentionRuns.asked))
          .get(),
      ofIssue: (issue) =>
        db
          .select()
          .from(mentionRuns)
          .where(eq(mentionRuns.issue, issue))
          .all()
          .sort((a, b) => a.asked - b.asked),
    })),
  );
}
