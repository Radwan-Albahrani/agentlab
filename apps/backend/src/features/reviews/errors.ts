// A review asked for in a chat that was refused or failed, and the `review-pr` command's own failure: what to print.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class ReviewAskFailed extends Schema.TaggedError<ReviewAskFailed>()('ReviewAskFailed', {
  message: Schema.String,
}) {}
