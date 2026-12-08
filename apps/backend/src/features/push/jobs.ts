// The hub's push queue: one notification to one device (web push) or one person's iPhone (Bark), retried while the
// service is down.
import { defineJob, handle, workerOf, type JobDef } from '@agentlab/platform/queue';
import type { ConnectionOptions, Worker } from 'bullmq';
import { z } from 'zod';
import type { Bark, Ping } from './bark.client.ts';
import type { PushApi } from './service.ts';
import type { WebPush } from './webpush.client.ts';
import { sendBark, sendWebPush } from './utils/senders.ts';

export const PUSH = 'push';

// a notification an hour late is noise: a few tries, then failed with its reason
const NOTIFY_TRIES = { attempts: 5, backoff: { type: 'exponential', delay: 10_000 } };

export const webPushJob = defineJob({
  queue: PUSH,
  name: 'web-push',
  schema: z.object({
    person: z.string(),
    endpoint: z.url(),
    case: z.string(), // one notification per case: a later one replaces it (its tag and Topic)
    message: z.record(z.string(), z.unknown()),
  }),
  title: (d) => `Notification for ${d.person}`,
  options: NOTIFY_TRIES,
});

export const PingSchema = z.object({
  person: z.string(),
  title: z.string(),
  body: z.string(),
  subtitle: z.string(),
  level: z.string(),
  group: z.string(),
  kind: z.string(),
  profile: z.string(),
  url: z.string(),
});

export const barkJob = defineJob({
  queue: PUSH,
  name: 'bark',
  schema: PingSchema,
  title: (d) => `iPhone push for ${d.person}`,
  options: NOTIFY_TRIES,
});

export const PUSH_DEFS: readonly JobDef[] = [webPushJob, barkJob];

export interface WebPushData {
  person: string;
  endpoint: string;
  case: string;
  message: Record<string, unknown>;
}

// What the senders hand to the push queue; a fake in tests that run without Valkey.
export interface PushBackground {
  webPush(data: WebPushData): Promise<void>;
  bark(p: Ping): Promise<void>;
}

export interface PushSenders {
  push: PushApi;
  webpush: WebPush;
  bark: Bark;
  fetch?: typeof fetch;
}

export function pushWorker(connection: ConnectionOptions, s: PushSenders): Worker {
  return workerOf(
    PUSH,
    [handle(webPushJob, (d) => sendWebPush(s, d)), handle(barkJob, (d, job) => sendBark(s, d, job))],
    connection,
    { concurrency: 8 },
  );
}
