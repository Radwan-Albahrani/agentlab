// The comments as the rest of the service reads them: one by its id, an issue's with their threads, how many each
// issue has and the reactions on them. The rules for writing one are in utils/.
import { Context, Effect, Layer } from 'effect';
import {
  CommentsRepository,
  type CommentPatch,
  type CommentRow,
  type NewComment,
  type ReactionRow,
} from './repository.ts';

export interface CommentsApi {
  byId(id: string): CommentRow | undefined;
  insert(row: NewComment): CommentRow;
  update(id: string, patch: CommentPatch): void;
  ofIssue(issue: string): CommentRow[];
  replies(issue: string, root: string): CommentRow[];
  count(issue: string): number;
  // count() for many issues at once, by issue id (only those with a comment)
  counts(issues: string[]): Map<string, number>;
  reactionsOf(comment: string): ReactionRow[];
  reactionOf(comment: string, emoji: string, who: string): ReactionRow | undefined;
  hasEmoji(comment: string, emoji: string): boolean;
  addReaction(row: ReactionRow): void;
  removeReaction(comment: string, emoji: string, who: string): void;
}

export class CommentsService extends Context.Service<CommentsService, CommentsApi>()('docket/CommentsService') {
  static readonly layer = Layer.effect(
    CommentsService,
    Effect.gen(function* commentsService() {
      const repo = yield* CommentsRepository;
      return {
        ...repo,
        count: (issue) => repo.counts([issue]).get(issue) ?? 0,
      };
    }),
  ).pipe(Layer.provide(CommentsRepository.layer));
}
