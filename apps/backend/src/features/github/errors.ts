// What GitHub's API answered with an error (its status and its message), and a call that got no answer or could not be
// made at all (the connection dropped, the App's key does not sign): the error that caused it.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { errorText } from '@agentlab/platform/utils/text';
import { Schema } from 'effect';

export class GitHubError extends Schema.TaggedError<GitHubError>()('GitHubError', {
  status: Schema.Number,
  detail: Schema.String,
}) {
  override get message(): string {
    return `GitHub ${this.status}: ${this.detail}`;
  }
}

export class GitHubCallFailed extends Schema.TaggedError<GitHubCallFailed>()('GitHubCallFailed', {
  cause: Schema.Unknown,
}) {
  override get message(): string {
    return errorText(this.cause);
  }
}
