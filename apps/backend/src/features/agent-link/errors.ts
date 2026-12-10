// What the link refuses: a call to an agent with no live link (the call fails as unreachable, and its job tries again),
// and a refusal of the runs' rules with the status the agent's call fails with.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class AgentUnreachable extends Schema.TaggedError<AgentUnreachable>()('AgentUnreachable', {
  message: Schema.String,
}) {}

export class AgentCallRefused extends Schema.TaggedError<AgentCallRefused>()('AgentCallRefused', {
  message: Schema.String,
  status: Schema.Number,
}) {}
