// What snoozing a row refuses.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class WhichRow extends Schema.TaggedError<WhichRow>()('WhichRow', { message: Schema.String }) {}
