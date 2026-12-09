// The comments feature: what people and agents write on an issue, with its threads, mentions and reactions.
export { CommentsController } from './controller.ts';
export {
  CommentsRepository,
  type CommentPatch,
  type CommentRow,
  type CommentsStore,
  type NewComment,
  type ReactionRow,
} from './repository.ts';
export { comments, reactions, type CommentAuthor } from './schema.ts';
export { CommentsService, type CommentsApi } from './service.ts';
export {
  comment,
  commentsOf,
  deleteComment,
  editComment,
  react,
  reactionsOf,
  resolveThread,
  shareComment,
} from './utils/comments.ts';
export { authorKey, insertComment, rootOf, tellFollowers } from './utils/thread.ts';
