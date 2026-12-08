import { Schema } from 'effect';

// A host check or job that threw: which one, and what it said. The watcher records it on the activity log.
// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError makes the class; it throws nothing
export class CheckFailed extends Schema.TaggedError<CheckFailed>()('CheckFailed', {
  check: Schema.String,
  why: Schema.String,
}) {
  override get message(): string {
    return `${this.check} check failed: ${this.why}`;
  }
}

export const whyOf = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

// A promise's failure as a CheckFailed.
export const failing = (check: string) => (error: unknown) => new CheckFailed({ check, why: whyOf(error) });
