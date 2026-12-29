// What a step of stacking pull requests fails with: GitHub's HTTP status when it answered with one.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class PrStackFailed extends Schema.TaggedError<PrStackFailed>()('PrStackFailed', {
  why: Schema.String,
  status: Schema.optional(Schema.Number),
}) {
  override get message(): string {
    return this.why;
  }
}
