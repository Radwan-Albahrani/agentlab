// What the push queue's jobs do: one web push, one Bark push, and one push now.
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import type { Job } from 'bullmq';
import { UnrecoverableError } from 'bullmq';
import type { z } from 'zod';
import type { Ping } from './types.ts';
import { dated, delayOf, refused } from './bark.ts';
import type { PushSenders, webPushJob } from '@/features/push/jobs.ts';

// A push held up this long (the internet was down) is dropped when what it told of no longer waits. Sooner than this
// the case may not be kept yet, so it is not asked.
const HELD_UP_MS = 2 * MINUTE_MS;

function over(s: PushSenders, person: string, key: string | undefined, since: number | undefined): boolean {
  if (!key || !since || Date.now() - since < HELD_UP_MS) return false;
  return s.stillWaits?.(person, key) === false;
}

// One web push: a subscription the push service calls gone (404, 410) is removed and the job ends there.
export async function sendWebPush(
  s: PushSenders,
  d: z.output<typeof webPushJob.schema>,
  queuedAt?: number,
): Promise<string> {
  if (d.waits && over(s, d.person, d.case, queuedAt)) return 'no longer waiting';
  const sub = s.push.subscriptions(d.person).find((x) => x.endpoint === d.endpoint);
  if (!sub) return 'the device unsubscribed';
  const status = await s.webpush.send(sub, d.message, d.case, s.fetch);
  if (status === 404 || status === 410) {
    s.push.unsubscribe(d.person, d.endpoint);
    throw new UnrecoverableError(`the push service says this device is gone (${status}); it was removed`);
  }
  if (status < 200 || status >= 300)
    throw new Error(status ? `the push service answered ${status}` : 'the push service is unreachable');
  return 'sent';
}

// One Bark push: the person's history gets it once it went, or once it ran out of tries. Bark saying no (4xx) ends it
// at once; a phone marked for re-registration is skipped until a test push or a new key clears the mark.
export async function sendBark(s: PushSenders, p: Ping, job: Pick<Job, 'attemptsMade' | 'opts'>): Promise<string> {
  const settings = s.push.settings(p.person);
  const why = s.bark.unsendable(settings);
  if (why) throw new UnrecoverableError(why);
  if (settings.reregister) return 'skipped: Bark on this iPhone has no push token';
  if (over(s, p.person, p.waiting, p.at)) return 'no longer waiting';
  const result = await s.bark.post(s.bark.payload(dated(p, Date.now()), settings));
  const last = refused(result) || job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
  if (result[0] || last) s.push.record(p, result);
  s.push.note(p.person, result);
  if (!result[0]) {
    const reason = result[1] || 'Bark refused it';
    throw refused(result) ? new UnrecoverableError(reason) : new Error(reason);
  }
  return `sent ${delayOf(p, Date.now())}`.trim();
}

// One push now, logged: what the Notifications page's Test button and the iPhone link do (the person waits). It tries
// even while the phone is marked for re-registration, so the person can check their fix.
export async function sendNow(s: Pick<PushSenders, 'push' | 'bark'>, p: Ping): Promise<[boolean, string, number?]> {
  const settings = s.push.settings(p.person);
  const why = s.bark.unsendable(settings);
  if (why) return [false, why];
  const result = await s.bark.post(s.bark.payload(p, settings));
  s.push.record(p, result);
  s.push.note(p.person, result);
  return result;
}
