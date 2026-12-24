// A note refused (too many), and the `notify` command's own failure: what to print.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class TooManyNotes extends Schema.TaggedError<TooManyNotes>()('TooManyNotes', {
  message: Schema.String,
}) {}

export class NotifyFailed extends Schema.TaggedError<NotifyFailed>()('NotifyFailed', {
  message: Schema.String,
}) {}
