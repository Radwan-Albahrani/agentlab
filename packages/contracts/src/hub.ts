// Web app -> hub, and Docket -> hub. The hub serves both: the web app's calls on :8080 behind the edge (who is asking
// comes from the gate's headers, never from the body), Docket's notices on its internal :8081 (docket-notify.ts).
// A POST from the web app answers with a toast (`message`) or a refusal (`error`, HTTP 400/403/404); the screens' GETs
// are page shapes the web app types itself (hub/web/src/api/types.ts).
import { z } from 'zod';
import { call } from './rpc.ts';

export { NOTICE_KINDS, notify } from './docket-notify.ts';

export const Toast = z.object({ message: z.string() });
export type Toast = z.infer<typeof Toast>;

// A failed job of an agent's, a companion's or the host's queue, tried again or dismissed.
export const JobAgain = z.object({ queue: z.string(), id: z.string() });

// A browser's push subscription (PushSubscription.toJSON()): https only.
export const PushSubscription = z.object({
  endpoint: z.string().startsWith('https://'),
  keys: z.object({ p256dh: z.string(), auth: z.string() }),
});

export const hub = {
  nav: call({ method: 'GET', path: '/api/nav', input: z.object({}), output: z.record(z.string(), z.unknown()) }),
  overview: call({
    method: 'GET',
    path: '/api/overview',
    input: z.object({}),
    output: z.record(z.string(), z.unknown()),
  }),
  // a row of the person's own Needs-you put off until `until` (epoch seconds; 0 brings it back)
  snooze: call({
    method: 'POST',
    path: '/api/inbox/snooze',
    input: z.object({ key: z.string(), until: z.number() }),
    output: Toast,
  }),
  subscribe: call({
    method: 'POST',
    path: '/api/push/subscribe',
    input: z.object({ subscription: PushSubscription }),
    output: Toast,
  }),
  unsubscribe: call({
    method: 'POST',
    path: '/api/push/unsubscribe',
    input: z.object({ endpoint: z.string() }),
    output: Toast,
  }),
  // what a display key shows: always, all but while presenting, or never (the keys are the hub's display items)
  displayMode: call({
    method: 'POST',
    path: '/api/display/mode',
    input: z.object({ key: z.string(), value: z.enum(['show', 'present', 'hide']) }),
    output: Toast,
  }),
  presenting: call({
    method: 'POST',
    path: '/api/display/presenting',
    input: z.union([z.object({ on: z.boolean() }), z.object({ toggle: z.literal(true) })]),
    output: Toast,
  }),
  hostJobRetry: call({ method: 'POST', path: '/api/host/jobs/retry', input: JobAgain, output: Toast }),
  hostJobDismiss: call({ method: 'POST', path: '/api/host/jobs/dismiss', input: JobAgain, output: Toast }),
} as const;
