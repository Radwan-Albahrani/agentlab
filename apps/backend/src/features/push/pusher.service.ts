// A look for each person with a web push subscription at the cases waiting on them: a case that was not waiting at the
// last look becomes one `web-push` job per device. The cases seen are kept (hub.db), so a case that began waiting while
// the hub was down still goes out; a person's first look in a run with nothing kept starts from what waits now: no
// backlog. A look is made when something changed (a change event) and by a slow sweep for the sources that tell
// nothing yet.
import type { PushBackground } from './jobs.ts';
import type { PushApi } from './service.ts';
import type { SentApi } from './sent.service.ts';
import type { Message } from './webpush.client.ts';

export const SWEEP = 30; // s between looks nothing prompted

export type Cases = Record<string, Message>; // {case key: {title, body, url}}

export class Pusher {
  private readonly looked = new Set<string>(); // the people looked at since the hub started
  private readonly push: PushApi;
  private readonly sent: SentApi;
  private readonly background: PushBackground;
  cases: (person: string) => Promise<Cases>;

  constructor(push: PushApi, sent: SentApi, background: PushBackground, cases: (person: string) => Promise<Cases>) {
    this.push = push;
    this.sent = sent;
    this.background = background;
    this.cases = cases;
  }

  // One look for everyone; one person's failure never stops the others'.
  async round(onError: (person: string, error: unknown) => void): Promise<void> {
    for (const person of this.push.people()) {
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
    const kept = this.sent.webPushSeen(person);
    const first = !this.looked.has(person) && kept.length === 0;
    const before = first ? new Set(keys) : new Set(kept);
    this.looked.add(person);
    for (const key of keys.filter((k) => !before.has(k))) {
      await this.send(person, key, { ...now[key], tag: key, badge: keys.length });
    }
    this.sent.setWebPushSeen(person, keys);
  }

  // One notification to each of the person's devices.
  async send(person: string, key: string, message: Message): Promise<void> {
    for (const sub of this.push.subscriptions(person)) {
      await this.background.webPush({ person, endpoint: sub.endpoint, case: key, message });
    }
  }
}
