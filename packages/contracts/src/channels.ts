// Channels <-> companions: a person's channels service (apps/channels) owns their chat-app connections and serves the
// companions attached to them. Inbound events go to a queue per companion, outbound sends to a queue per channel,
// reads are HTTP calls; a companion may take over parts of the handling with hooks it serves itself. Served by the
// channels service, except `hooks`, which a companion serves.
import { CHAT_APPS } from '@agentlab/cluster';
import { z } from 'zod';
import { call, Done } from './rpc.ts';

export const CHANNELS_PORT = 8794; // queries and control, on the person's channels network
export const WEBHOOK_PORT = 8791; // GOWA's webhook, on each WhatsApp channel's own network
export const HOOKS_VERSION = 1; // a companion's hooks answer for this version, or are not called

// A channel's id: cluster-unique, a companion name's rules (leafy-slack, work-whatsapp).
export const ChannelId = z.string().regex(/^[a-z][a-z0-9-]{1,40}$/);
export const CompanionName = z.string().regex(/^[a-z][a-z0-9-]{0,40}$/);
export const Trigger = z.string().regex(/^\/[\p{L}\p{N}_-]{1,30}$/u);

// --- the lifecycle (apps/channels/src/machine.ts) -----------------------------------------------------------------

export const CHANNEL_STATES = [
  'unconfigured',
  'connecting',
  'pairing',
  'live',
  'offline',
  'failed',
  'paused',
  'removing',
  'removed',
] as const;
export const ChannelState = z.enum(CHANNEL_STATES);
export type ChannelState = z.infer<typeof ChannelState>;

export const FAIL_REASONS = ['token_revoked', 'banned', 'locked', 'intents_missing', 'retries_exhausted'] as const;
export const FailReason = z.enum(FAIL_REASONS);
export type FailReason = z.infer<typeof FailReason>;

// --- channels and their attachments ---------------------------------------------------------------------------------

// A companion attached to a channel, with its own settings there: on a shared channel each companion has its own
// trigger words and access list, and the channel's default (at most one) gets what addresses nobody.
export const Attachment = z.strictObject({
  companion: CompanionName,
  name: z.string().min(1).max(60), // how its messages are signed where the app shows no sender (WhatsApp)
  default: z.boolean(),
  triggers: z.array(Trigger).max(5), // [] : `/<companion>`
  access: z.array(z.string().min(1)).max(500), // besides the owner, who may give it work here
  hooks: z.url().nullable(), // its hooks' base URL, null for none (the defaults alone)
});
export type Attachment = z.infer<typeof Attachment>;

export const Channel = z.strictObject({
  id: ChannelId,
  app: z.enum(CHAT_APPS),
  owner: z.string().min(1), // the person (person() slug)
  label: z.string().max(80),
  attach: z.array(Attachment).max(20),
});
export type Channel = z.infer<typeof Channel>;

// What anyone allowed to see a channel sees; admins see app, state and reason only (the hub cuts the rest).
export const ChannelStatus = z.strictObject({
  id: ChannelId,
  app: z.enum(CHAT_APPS),
  state: ChannelState,
  reason: FailReason.nullable(), // set in `failed` only
  retries: z.number().int().min(0),
  attached: z.array(CompanionName),
});
export type ChannelStatus = z.infer<typeof ChannelStatus>;

// --- inbound: queue `channel-in.<companion>`, job id `<channel>.<app event id>` --------------------------------------

export const Button = z.tuple([z.string(), z.string(), z.string(), z.enum(['primary', 'danger']).nullable()]);
const Json = z.record(z.string(), z.unknown());

export const InMessage = z.strictObject({
  channel: z.string(),
  ts: z.string(),
  thread: z.string().nullable(),
  user: z.string().nullable(),
  text: z.string(),
  raw_text: z.string(),
  files: z.array(Json),
  mentioned: z.boolean(),
  dm: z.boolean(),
  bot: z.boolean(),
  native: Json.nullable(),
});

export const InAction = z.strictObject({
  action: z.string(),
  value: z.string(),
  user: z.string(),
  channel: z.string(),
  ts: z.string(),
  thread: z.string().nullable(),
});

export const Inbound = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('message'), channel: ChannelId, message: InMessage }),
  z.strictObject({ kind: z.literal('action'), channel: ChannelId, action: InAction }),
  z.strictObject({ kind: z.literal('change'), channel: ChannelId, conversation: z.string(), ts: z.string() }),
  z.strictObject({ kind: z.literal('status'), channel: ChannelId, status: ChannelStatus }),
]);
export type Inbound = z.infer<typeof Inbound>;

export const inboundQueue = (companion: string): string => `channel-in.${companion}`;
export const outboundQueue = (channel: string): string => `channel-out.${channel}`;

// BullMQ job ids may not hold ':': an app id that does (Discord's, WhatsApp's chat JIDs) is kept readable without it.
export function jobKey(...parts: readonly string[]): string {
  return parts.map((p) => p.replaceAll(':', '_')).join('.');
}

// --- outbound: queue `channel-out.<channel>`, job id `<companion>.<key>` (a retry never sends twice) -----------------

const Look = z.strictObject({
  md: z.string().nullable().optional(),
  note: z.string().nullable().optional(),
  buttons: z.array(Button).nullable().optional(),
  aloud: z.string().nullable().optional(),
});

export const Send = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('post'),
    conversation: z.string(),
    thread: z.string().nullable(),
    text: z.string(),
    look: Look.extend({ broadcast: z.boolean().optional(), noteBelow: z.boolean().optional() }).optional(),
  }),
  z.strictObject({
    op: z.literal('update'),
    conversation: z.string(),
    ts: z.string(),
    text: z.string(),
    look: Look.optional(),
  }),
  z.strictObject({
    op: z.literal('noteOnly'),
    conversation: z.string(),
    thread: z.string().nullable(),
    line: z.string(),
  }),
  z.strictObject({
    op: z.literal('react'),
    conversation: z.string(),
    ts: z.string(),
    emoji: z.string(),
    remove: z.boolean().optional(),
  }),
  z.strictObject({ op: z.literal('delete'), conversation: z.string(), ts: z.string() }),
  z.strictObject({
    op: z.literal('startThread'),
    conversation: z.string(),
    title: z.string(),
    text: z.string(),
    look: Look.optional(),
  }),
  z.strictObject({
    op: z.literal('upload'),
    conversation: z.string(),
    thread: z.string().nullable(),
    files: z.array(z.string().min(1)).min(1), // spool paths, as mounted in both
    comment: z.string().nullable(),
  }),
  z.strictObject({ op: z.literal('updateCaption'), conversation: z.string(), ts: z.string(), md: z.string() }),
  z.strictObject({ op: z.literal('renameThread'), conversation: z.string(), thread: z.string(), title: z.string() }),
  z.strictObject({
    op: z.literal('turnEnded'),
    conversation: z.string(),
    ts: z.string(),
    md: z.string(),
    outcome: z.string(),
  }),
]);
export type Send = z.infer<typeof Send>;

export const Outbound = z.strictObject({ companion: CompanionName, send: Send });
export type Outbound = z.infer<typeof Outbound>;

// A send's result: the message's ts (and a started thread's), or why it was refused; a send never throws.
export const Sent = z.strictObject({
  ts: z.string().nullable(),
  thread: z.string().nullable(),
  refused: z.string().nullable(),
});
export type Sent = z.infer<typeof Sent>;

// --- queries (HTTP, a companion's key as its bearer token) -------------------------------------------------------

export const Query = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('replies'), conversation: z.string(), thread: z.string() }),
  z.strictObject({
    op: z.literal('threadMessages'),
    conversation: z.string(),
    thread: z.string(),
    triggerTs: z.string(),
    since: z.string().nullable(),
  }),
  z.strictObject({ op: z.literal('download'), files: z.array(Json), folder: z.string() }),
  z.strictObject({ op: z.literal('isAdmin'), conversation: z.string(), user: z.string() }),
  z.strictObject({ op: z.literal('botIn'), conversation: z.string() }),
  z.strictObject({ op: z.literal('openDm'), user: z.string() }),
  z.strictObject({ op: z.literal('findUpload'), conversation: z.string(), since: z.string() }),
]);
export type Query = z.infer<typeof Query>;

// --- hooks: a companion's own handling, called by the channels service ---------------------------------------------
// Opt-in, per concern. Each call has HOOK_TIMEOUT_MS; a hook that is missing, slow, throws, answers another version or
// breaks the schema counts as not there, and the default decides. No hook can loosen the safety floor (floor.ts).

export const HOOK_TIMEOUT_MS = 2_000;
export const HOOKS = ['canGiveWork', 'isTriggered', 'route', 'onInbound', 'render', 'beforeSend'] as const;
export const HookName = z.enum(HOOKS);
export type HookName = z.infer<typeof HookName>;

export const HookAsk = z.discriminatedUnion('hook', [
  // may this person give it work here (default: the owner and the attachment's access list)
  z.strictObject({ hook: z.literal('canGiveWork'), channel: ChannelId, user: z.string(), conversation: z.string() }),
  // is this message addressed to it (default: one of its trigger words, or its name mentioned)
  z.strictObject({ hook: z.literal('isTriggered'), channel: ChannelId, message: InMessage }),
  // which companion takes a message on a shared channel; the default's answer is given ('' : nobody)
  z.strictObject({ hook: z.literal('route'), channel: ChannelId, message: InMessage, fallback: z.string() }),
  // a message about to be queued for it: keep (possibly changed) or drop
  z.strictObject({ hook: z.literal('onInbound'), channel: ChannelId, message: InMessage }),
  // Markdown about to be sent: the text to send instead
  z.strictObject({ hook: z.literal('render'), channel: ChannelId, conversation: z.string(), md: z.string() }),
  // a send about to go out: send it (possibly changed) or refuse with a reason
  z.strictObject({ hook: z.literal('beforeSend'), channel: ChannelId, send: Send }),
]);
export type HookAsk = z.infer<typeof HookAsk>;

export const HookAnswer = z.discriminatedUnion('hook', [
  z.strictObject({ hook: z.literal('canGiveWork'), allow: z.boolean() }),
  z.strictObject({ hook: z.literal('isTriggered'), triggered: z.boolean() }),
  z.strictObject({ hook: z.literal('route'), companion: z.string() }),
  z.strictObject({ hook: z.literal('onInbound'), message: InMessage.nullable() }),
  z.strictObject({ hook: z.literal('render'), text: z.string() }),
  z.strictObject({ hook: z.literal('beforeSend'), send: Send.nullable(), refused: z.string().nullable() }),
]);
export type HookAnswer = z.infer<typeof HookAnswer>;

export const hooks = {
  // the hooks it serves; any other is never called
  which: call({
    method: 'GET',
    path: '/channel-hooks',
    input: z.object({}),
    output: z.strictObject({ version: z.number().int(), hooks: z.array(HookName) }),
  }),
  ask: call({
    method: 'POST',
    path: '/channel-hooks/ask',
    input: z.strictObject({ version: z.literal(HOOKS_VERSION), ask: HookAsk }),
    output: HookAnswer,
  }),
} as const;

// --- the service's API ------------------------------------------------------------------------------------------

export const channels = {
  // every channel of the person and its state (the control key), or the attached ones (a companion's key)
  list: call({ method: 'GET', path: '/api/channels', input: z.object({}), output: z.array(ChannelStatus) }),
  // a read through a channel the caller is attached to
  query: call({
    method: 'POST',
    path: '/api/channels/query',
    input: z.strictObject({ channel: ChannelId, query: Query }),
    output: z.strictObject({ result: z.unknown() }),
  }),
  // the control key's: the person's channels and attachments as the cluster now has them, applied live
  apply: call({
    method: 'POST',
    path: '/api/channels/apply',
    input: z.strictObject({ channels: z.array(Channel) }),
    output: Done,
  }),
  // the control key's: a lifecycle event the person gave (Pause, Resume, Restart, Remove)
  control: call({
    method: 'POST',
    path: '/api/channels/control',
    input: z.strictObject({ channel: ChannelId, event: z.enum(['PAUSE', 'RESUME', 'RESTART', 'REMOVE']) }),
    output: ChannelStatus,
  }),
} as const;
