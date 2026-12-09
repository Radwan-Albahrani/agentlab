import { Schema } from 'effect';

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError makes the class; it throws nothing
export class UnknownSetting extends Schema.TaggedError<UnknownSetting>()('UnknownSetting', { key: Schema.String }) {
  override get message(): string {
    return `no setting is called ${this.key}`;
  }
}

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError makes the class; it throws nothing
export class CompanionInvalid extends Schema.TaggedError<CompanionInvalid>()('CompanionInvalid', {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}
