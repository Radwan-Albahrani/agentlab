// The comments' rows: an issue's comments, their threads and the reactions on them.
import { and, asc, count, eq, inArray, sql } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Docket } from '../../entry/docket/base.ts';
import { comments, reactions } from './schema.ts';

export type CommentRow = typeof comments.$inferSelect;
export type NewComment = typeof comments.$inferInsert;
export type CommentPatch = Partial<typeof comments.$inferInsert>;
export type ReactionRow = typeof reactions.$inferSelect;

export interface CommentsStore {
  byId(id: string): CommentRow | undefined;
  insert(row: NewComment): CommentRow;
  update(id: string, patch: CommentPatch): void;
  // an issue's comments in the order they were made (those made in one millisecond keep theirs)
  ofIssue(issue: string): CommentRow[];
  // a thread's replies, the oldest first
  replies(issue: string, root: string): CommentRow[];
  // the comments that are not deleted, by issue (only those with a comment)
  counts(issues: string[]): Map<string, number>;
  reactionsOf(comment: string): ReactionRow[];
  reactionOf(comment: string, emoji: string, who: string): ReactionRow | undefined;
  // anyone's reaction with this emoji on the comment
  hasEmoji(comment: string, emoji: string): boolean;
  addReaction(row: ReactionRow): void;
  removeReaction(comment: string, emoji: string, who: string): void;
}

export class CommentsRepository extends Context.Service<CommentsRepository, CommentsStore>()(
  'docket/CommentsRepository',
) {
  static readonly layer = Layer.effect(
    CommentsRepository,
    Effect.map(Docket, ({ db }) => ({
      byId: (id) => db.select().from(comments).where(eq(comments.id, id)).get(),
      insert: (row) => db.insert(comments).values(row).returning().get(),
      update: (id, patch) => {
        db.update(comments).set(patch).where(eq(comments.id, id)).run();
      },
      ofIssue: (issue) =>
        db
          .select()
          .from(comments)
          .where(eq(comments.issue, issue))
          .orderBy(asc(comments.created), sql`rowid`)
          .all(),
      replies: (issue, root) =>
        db
          .select()
          .from(comments)
          .where(and(eq(comments.issue, issue), eq(comments.parent, root)))
          .all()
          .sort((a, b) => a.created - b.created),
      counts: (ids) =>
        new Map(
          db
            .select({ issue: comments.issue, n: count() })
            .from(comments)
            .where(and(inArray(comments.issue, ids), eq(comments.deleted, false)))
            .groupBy(comments.issue)
            .all()
            .map((r) => [r.issue, r.n]),
        ),
      reactionsOf: (comment) => db.select().from(reactions).where(eq(reactions.comment, comment)).all(),
      reactionOf: (comment, emoji, who) =>
        db
          .select()
          .from(reactions)
          .where(and(eq(reactions.comment, comment), eq(reactions.emoji, emoji), eq(reactions.who, who)))
          .get(),
      hasEmoji: (comment, emoji) =>
        db
          .select()
          .from(reactions)
          .where(and(eq(reactions.comment, comment), eq(reactions.emoji, emoji)))
          .get() !== undefined,
      addReaction: (row) => {
        db.insert(reactions).values(row).run();
      },
      removeReaction: (comment, emoji, who) => {
        db.delete(reactions)
          .where(and(eq(reactions.comment, comment), eq(reactions.emoji, emoji), eq(reactions.who, who)))
          .run();
      },
    })),
  );
}
