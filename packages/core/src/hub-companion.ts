// Hub -> companion: what the hub asks a companion to do (a task from the hub, the owner's answer to a decision, a
// refresh, a poll change, a review, a case copied again, a test message, linking WhatsApp), on the companion's API
// (COMPANION_PORT, on its agent's network). The companion queues each ask as a job of its own and answers at once;
// the hub's `ask` job retries while the companion can't take it. Its jobs are served with `jobs` (jobs.ts) on the same
// API. Written by the hub's port as the calls it makes; the companion's `companion.ts` takes these over.
import { z } from 'zod';
import { call, Done } from './rpc.ts';

export const COMPANION_PORT = 8792;
// The key the hub calls a companion's API with (a bearer token), in the companion's secrets folder; agentctl makes it
export const HUB_KEY_FILE = 'hub-key.txt';

export const HubAsk = z.discriminatedUnion('type', [
  // a task to start: what to do, in which channel ('' for the companion to pick), the owner sees its posts first
  z.object({ type: z.literal('task'), text: z.string().min(1).max(4000), channel: z.string(), review: z.boolean() }),
  // the owner's yes or no on a decision, or a one-line change instead
  z.object({ type: z.literal('decide'), decision: z.string().min(1), approve: z.boolean() }),
  z.object({ type: z.literal('change'), decision: z.string().min(1), text: z.string().min(1).max(500) }),
  // multiple choice, a new closing time (epoch seconds), or close now
  z.object({
    type: z.literal('poll'),
    poll: z.string().min(1),
    multiple: z.boolean().optional(),
    closes: z.number().optional(),
    close: z.boolean().optional(),
  }),
  z.object({ type: z.literal('pulls') }),
  z.object({ type: z.literal('channels') }),
  z.object({ type: z.literal('review'), repo: z.string().min(1), number: z.number().int().positive() }),
  z.object({ type: z.literal('remirror'), task: z.string().min(1) }),
  // the owner's Stop of a running task (its key): its chats stop and it counts as stopped, never nudged or retried
  z.object({ type: z.literal('stop'), task: z.string().min(1) }),
  z.object({ type: z.literal('test'), app: z.string().min(1) }),
]);
export type HubAsk = z.infer<typeof HubAsk>;

export const hubCompanion = {
  // id: the hub's job id, so an ask the hub sends again (a retry after a timeout) is taken once
  ask: call({
    method: 'POST',
    path: '/api/hub/ask',
    input: z.object({ id: z.string().min(1).max(200), ask: HubAsk }),
    output: Done,
  }),
} as const;
