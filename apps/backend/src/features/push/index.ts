// The push feature: how the hub reaches a person. Web push to their browsers, Bark pings to their iPhone, what has been
// sent (so a restart repeats nothing), the queue that carries both, and the Notifications page.
import { Effect, Layer } from 'effect';
import { Answer } from '@/core/answer.ts';
import { PushController } from './controller.ts';
import { PushService } from './service.ts';
import { PushSentService } from './sent.service.ts';

// What push needs from the hub: its database (hub.db) and the hub's base.
export const PushLayer = Layer.mergeAll(PushService.layer, PushSentService.layer, PushController.layer);

// The hub's routes for it: where the hub's api lists them.
export const PUSH_ROUTES = Effect.runSync(
  Effect.map(PushController.make, ({ routes }) => routes).pipe(Effect.provide(Answer.layer)),
);

export { PushController } from './controller.ts';
export { notification, notifications } from './utils/notifications.ts';
export { sendBark, sendNow, sendWebPush } from './utils/senders.ts';
export { PushBarkClient, type BarkClient } from './bark.client.ts';
export { aesCbc, ping, refused, tokenless, type KeyState, type Result } from './utils/bark.ts';
export { NotASubscription, PushFailed, WatchFailed } from './errors.ts';
export {
  barkJob,
  PingSchema,
  PUSH,
  PUSH_DEFS,
  PushJobs,
  webPushJob,
  type PushBackground,
  type PushSenders,
  type WebPushData,
} from './jobs.ts';
export { PushPusherService, SWEEP, type Cases, type PusherApi } from './pusher.service.ts';
export { PushRepository } from './repository.ts';
export { PushSentRepository } from './sent.repository.ts';
export { barkAlerts, barkDevices, notifyLog, pushSubscriptions, sent } from './schema.ts';
export { PushSentService } from './sent.service.ts';
export { MAX_SUBSCRIPTIONS, PushService } from './service.ts';
export type { BarkApi, Mark, PushApi, SentApi, WebPushApi } from './utils/api.ts';
export { ALERTS_ON, DEFAULTS, randomText, type BarkSettings, type Reregister } from './utils/settings.ts';
export type { Message, Ping, Sent, Subscription } from './utils/types.ts';
export { KINDS, POLL as PING_POLL, type Kind } from './utils/watch.ts';
export { PushWatcherService, type WatcherApi } from './watcher.service.ts';
export { PushWebpushClient, type WebPushClient } from './webpush.client.ts';
export { b64, unb64 } from './utils/base64.ts';
export { encrypt } from './utils/encrypt.ts';
