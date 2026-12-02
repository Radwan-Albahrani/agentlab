// Every POLL s, for each person with a web push subscription: the cases waiting on them; a case that was not waiting
// at the last look becomes one `web-push` job per device. It starts from what waits now: no backlog.
import type { Background } from '../queue.ts';
import type { Message, WebPush } from './webpush.ts';

export const POLL = 5; // s

export type Cases = Record<string, Message>; // {case key: {title, body, url}}

export class Pusher {
  private readonly seen = new Map<string, Set<string>>();
  private readonly webpush: WebPush;
  private readonly background: Background;
  cases: (person: string) => Promise<Cases>;

  constructor(webpush: WebPush, background: Background, cases: (person: string) => Promise<Cases>) {
    this.webpush = webpush;
    this.background = background;
    this.cases = cases;
  }

  // One look for everyone; one person's failure never stops the others'.
  async round(onError: (person: string, error: unknown) => void): Promise<void> {
    for (const person of this.webpush.people()) {
      try {
        await this.check(person);
      } catch (error) {
        onError(person, error);
      }
    }
  }

  async check(person: string): Promise<void> {
    const now = await this.cases(person);
    const keys = Object.keys(now);
    const before = this.seen.get(person) ?? new Set(keys);
    this.seen.set(person, new Set(keys));
    for (const key of keys.filter((k) => !before.has(k))) {
      await this.send(person, key, { ...now[key], tag: key, badge: keys.length });
    }
  }

  // One notification to each of the person's devices.
  async send(person: string, key: string, message: Message): Promise<void> {
    for (const sub of this.webpush.subscriptions(person)) {
      await this.background.webPush({ person, endpoint: sub.endpoint, case: key, message });
    }
  }
}
