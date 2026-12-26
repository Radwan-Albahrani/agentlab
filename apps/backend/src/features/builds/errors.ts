// A shared build refused (too big, the disk full: its HTTP status) and a transfer or command that failed, in words for
// the person. Neither ever names a key, a repository or a build of somebody else.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class BuildsRefused extends Schema.TaggedError<BuildsRefused>()('BuildsRefused', {
  status: Schema.Number,
  message: Schema.String,
}) {}

export class BuildsFailed extends Schema.TaggedError<BuildsFailed>()('BuildsFailed', {
  message: Schema.String,
}) {}
