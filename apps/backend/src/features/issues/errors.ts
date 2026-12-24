// What issues refuse: no such issue (or one the person may not know of), too little access, and a change that can't be.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class IssueNotFound extends Schema.TaggedError<IssueNotFound>()('IssueNotFound', { message: Schema.String }) {}

export class IssueForbidden extends Schema.TaggedError<IssueForbidden>()('IssueForbidden', {
  message: Schema.String,
}) {}

// an issue an agent filed that was deleted: it stops asking
export class IssueDeleted extends Schema.TaggedError<IssueDeleted>()('IssueDeleted', {
  message: Schema.String,
  status: Schema.Number,
}) {}

export class IssueRefused extends Schema.TaggedError<IssueRefused>()('IssueRefused', { message: Schema.String }) {}
