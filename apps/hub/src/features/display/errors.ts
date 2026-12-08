// What choosing a display setting refuses.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class UnknownSetting extends Schema.TaggedError<UnknownSetting>()('UnknownSetting', {
  message: Schema.String,
}) {}
