// Why a repository could not be listed or added, in words for the owner.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class RepoFailed extends Schema.TaggedError<RepoFailed>()('RepoFailed', { message: Schema.String }) {}
