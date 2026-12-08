// What a browser's push subscription is refused for.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class NotASubscription extends Schema.TaggedError<NotASubscription>()('NotASubscription', {
  message: Schema.String,
}) {}
