// The hub's push queue: one notification to one device (web push) or one person's iPhone (Bark), retried while the
// service is down.
import { defineJob, handle, workerOf, type JobDef } from '@agentlab/platform/queue';
import type { ConnectionOptions, Worker } from 'bullmq';
import { Context, Effect, Layer } from 'effect';
import { z } from 'zod';
import type { BarkApi, PushApi, WebPushApi } from './utils/api.ts';
import { sendBark, sendWebPush } from './utils/senders.ts';
import type { Ping } from './utils/types.ts';

export const PUSH = 'push';

// a notification an hour late is noise: tries for about two minutes (1 s, 2 s, 4 s...), then failed with its reason
const NOTIFY_TRIES = { attempts: 8, backoff: { type: 'exponential', delay: 1_000 } };

export const webPushJob = defineJob({
  queue: PUSH,
  name: 'web-push',
  schema: z.object({
    person: z.string(),
    endpoint: z.url(),
    case: z.string(), // one notification per case: a later one replaces it (its tag and Topic)
    message: z.record(z.string(), z.unknown()),
    waits: z.boolean().optional(), // told because the case waits on the person: not told late once it no longer does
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
  at: z.number().optional(),
  waiting: z.string().optional(), // the case that waits on the person, when that is why it is told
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
  waits?: boolean;
}

// What the senders hand to the push queue; a fake in tests that run without Valkey.
export interface PushBackground {
  webPush(data: WebPushData): Promise<void>;
  bark(p: Ping): Promise<void>;
}

export interface PushSenders {
  push: PushApi;
  webpush: WebPushApi;
  bark: BarkApi;
  fetch?: typeof fetch;
  stillWaits?: (person: string, key: string) => boolean; // whether the case still waits on the person
}

export class PushJobs extends Context.Service<
  PushJobs,
  { readonly worker: (connection: ConnectionOptions) => Effect.Effect<Worker> }
>()('agentlab/push/PushJobs') {
  static make(s: PushSenders) {
    return {
      worker: (connection: ConnectionOptions) =>
        Effect.sync(() =>
          workerOf(
            PUSH,
            [
              handle(webPushJob, (d, job) => sendWebPush(s, d, job.timestamp)),
              handle(barkJob, (d, job) => sendBark(s, d, job)),
            ],
            connection,
            { concurrency: 8 },
          ),
        ),
    };
  }

  static layer(s: PushSenders): Layer.Layer<PushJobs> {
    return Layer.succeed(PushJobs, PushJobs.make(s));
  }
}
