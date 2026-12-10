// The comments feature: what people and agents write on an issue, with its threads, mentions and reactions.
import { Layer } from 'effect';
import { CommentsController } from './controller.ts';
import { CommentsEditService } from './edit.service.ts';
import { CommentsService } from './service.ts';

// What the comments need from the process: the database, its transactions, the Docket base, what lies outside, and the
// boards' and issues' services.
export const CommentsLayer = Layer.mergeAll(CommentsService.layer, CommentsEditService.layer, CommentsController.layer);

export { CommentsController } from './controller.ts';
export { CommentsEditService } from './edit.service.ts';
export { CommentForbidden, CommentNotFound, CommentRefused } from './errors.ts';
export { CommentsRepository } from './repository.ts';
export { comments, reactions, type CommentAuthor } from './schema.ts';
export { CommentsService } from './service.ts';
export { authorKey, linearName } from './utils/author.ts';
export type {
  Asked,
  CommentOptions,
  CommentPatch,
  CommentRow,
  CommentView,
  NewComment,
  ReactionRow,
  ReactionView,
} from './utils/types.ts';
