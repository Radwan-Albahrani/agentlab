// The service's refusals: what a caller asked for that it may not (409 over HTTP), and a channel not live yet (503 over
// HTTP; a send's job tries again later).
export class Refused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Refused';
  }
}

export class NotLive extends Error {
  constructor(state: string) {
    super(`the channel is ${state}; try again once it is live`);
    this.name = 'NotLive';
  }
}
