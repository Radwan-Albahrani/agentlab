import { Schema } from 'effect';

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError makes the class; it throws nothing
export class UnknownCompanionSetting extends Schema.TaggedError<UnknownCompanionSetting>()('UnknownCompanionSetting', {
  key: Schema.String,
}) {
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

// What the owner asked of a companion that can't be done, and why, in words for them.
// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError makes the class; it throws nothing
export class CompanionRefused extends Schema.TaggedError<CompanionRefused>()('CompanionRefused', {
  message: Schema.String,
}) {
  static of(message: string): CompanionRefused {
    return new CompanionRefused({ message });
  }
}
