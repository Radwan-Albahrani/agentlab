// The agent's MCP servers could not be registered: Codex's config would not parse, or could not be written.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class CodexConfigRefused extends Schema.TaggedError<CodexConfigRefused>()('CodexConfigRefused', {
  message: Schema.String,
}) {}
