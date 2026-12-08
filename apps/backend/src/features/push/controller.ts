// The person's own notifications: this browser's web push subscription, and their iPhone (Bark) settings page.
import { asString as str } from '@agentlab/platform/utils/json';
import { route, type Route } from '../../hub/routes.ts';
import { answered } from '../../hub/utils/answer.ts';
import { notification, notifications } from './utils/notifications.ts';

export const PUSH_ROUTES: readonly Route[] = [
  route('GET', '/api/push', 'overview.needs', (v) => ({
    key: v.hub.webpush.publicKey(),
    devices: v.hub.push.subscriptions(v.ctx.viewer.email).length,
  })),
  route('GET', '/api/notifications', 'page.notifications', (v) => notifications(v)),
  route('POST', '/api/notify/(test|mute|encrypt|minutes|enckey|key|unlink|alert)', 'page.notifications', (v, m, b) =>
    notification(v.hub, v.ctx, m[0] ?? '', b),
  ),
  // this browser's push subscription, the signed-in person's own
  route('POST', '/api/push/(subscribe|unsubscribe)', 'overview.needs', (v, m, b) =>
    m[0] === 'subscribe'
      ? answered('hub.push.subscribe', v.hub.push.subscribe(v.ctx.viewer.email, b['subscription']))
      : v.hub.push.unsubscribe(v.ctx.viewer.email, str(b['endpoint'])),
  ),
];
