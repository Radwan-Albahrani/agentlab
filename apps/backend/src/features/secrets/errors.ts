// What a secret change is refused with, in words for the person.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class SecretRefused extends Schema.TaggedError<SecretRefused>()('SecretRefused', { message: Schema.String }) {}
