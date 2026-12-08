// mention_runs: reads and writes only.
import { and, desc, eq, gte, or } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { comments, mentionRuns } from '../../../docket/db/schema.ts';
import { Docket } from '../../../entry/docket/base.ts';

export type MentionRow = typeof mentionRuns.$inferSelect;

export interface MentionsStore {
  insert(row: MentionRow): void;
  get(id: string): MentionRow | undefined;
  save(id: string, patch: Partial<MentionRow>): void;
  // the last run a person asked in a thread
  lastAsked(issue: string, root: string, by: string): MentionRow | undefined;
  // an issue's runs, the oldest first
  ofIssue(issue: string): MentionRow[];
  // the agent's newest comment in the run's thread since it was asked
  replyTo(run: MentionRow): string | undefined;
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
      replyTo: (run) =>
        db
          .select({ id: comments.id })
          .from(comments)
          .where(
            and(
              eq(comments.issue, run.issue),
              gte(comments.created, run.asked),
              or(eq(comments.parent, run.root), eq(comments.id, run.root)),
              eq(comments.authorKind, 'agent'),
              eq(comments.authorAgent, run.agent),
              eq(comments.authorCompanion, run.companion),
            ),
          )
          .orderBy(desc(comments.created))
          .get()?.id,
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
