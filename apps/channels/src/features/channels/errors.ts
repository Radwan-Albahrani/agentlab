// The service's refusals: what a caller asked for that it may not (409 over HTTP), and a channel not live yet (503 over
// HTTP; a send's job tries again later).
import { Data } from 'effect';

export class Refused extends Data.TaggedError('Refused')<{ message: string }> {
  static of(message: string): Refused {
    return new Refused({ message });
  }
}

export class NotLive extends Data.TaggedError('NotLive')<{ state: string }> {
  override get message(): string {
    return `the channel is ${this.state}; try again once it is live`;
  }
}
