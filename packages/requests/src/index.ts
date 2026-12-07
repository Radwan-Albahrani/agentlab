// What an agent asks the host about its companions: files on the agent's own disk, since it may not open connections to
// the host. The agent writes ~/.agentlab/requests/<id>.json; the host watcher reads it (through its safe folder), acts,
// removes it and writes ~/.agentlab/results/<id>.json. Ownership is the path: an agent only names its own companions,
// and its owner's channels.
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { CHAT_APPS, COMPANION_NAME } from '@agentlab/cluster';
import { ChannelId, Trigger } from '@agentlab/contracts/channels';
import { writeFileAtomic } from '@agentlab/files';
import { z } from 'zod';

export const REQUESTS_DIR = '.agentlab/requests'; // under the agent's home
export const RESULTS_DIR = '.agentlab/results';
export const MAX_REQUEST_BYTES = 64 * 1024;
export const MAX_PER_TICK = 20; // an agent flooding its folder can't keep the watcher busy
export const REQUEST_ID = /^\d{13}-[0-9a-f]{8}$/; // epoch ms, then random: in order, never reused

const App = z.enum(CHAT_APPS);
const base = z.object({
  id: z.string().regex(REQUEST_ID),
  companion: z.string().regex(COMPANION_NAME),
  at: z.number(), // epoch ms the agent asked
});

export const CompanionRequest = z.discriminatedUnion('action', [
  base.extend({ action: z.literal('create'), displayName: z.string().trim().min(1).max(60) }),
  base.extend({ action: z.literal('remove') }),
  // the value is written by the watcher at once and never reaches a job, a result or a log
  base.extend({ action: z.literal('secret'), key: z.string().min(1), value: z.string().trim().min(1) }),
  base.extend({ action: z.literal('settings'), settings: z.record(z.string(), z.unknown()) }),
  base.extend({ action: z.enum(['restart', 'stop', 'start']) }),
]);
export type CompanionRequest = z.infer<typeof CompanionRequest>;

// What an agent asks about its owner's channels (their chat-app connections): ownership is the agent's owner's, and an
// attached companion must be the agent's own.
const channelBase = z.object({
  id: z.string().regex(REQUEST_ID),
  channel: ChannelId,
  at: z.number(),
});

export const ChannelRequest = z.discriminatedUnion('action', [
  channelBase.extend({ action: z.literal('channel-create'), app: App, label: z.string().trim().min(1).max(60) }),
  channelBase.extend({ action: z.literal('channel-remove') }),
  // like a companion's secret: written at intake, never in a job
  channelBase.extend({ action: z.literal('channel-secret'), key: z.string().min(1), value: z.string().trim().min(1) }),
  channelBase.extend({
    action: z.literal('channel-attach'),
    companion: z.string().regex(COMPANION_NAME),
    name: z.string().trim().max(60),
    default: z.boolean(),
    triggers: z.array(Trigger).max(5),
    access: z.array(z.string().min(1).max(121)).max(200),
  }),
  channelBase.extend({ action: z.literal('channel-detach'), companion: z.string().regex(COMPANION_NAME) }),
  channelBase.extend({ action: z.enum(['channel-pause', 'channel-resume', 'channel-restart']) }),
  // a bot channel's one companion swapped for another of the agent's
  channelBase.extend({ action: z.literal('channel-move'), companion: z.string().regex(COMPANION_NAME) }),
  channelBase.extend({ action: z.literal('channel-rename'), label: z.string().trim().min(1).max(40) }),
  // reads, answered at intake with `data`: every channel of the owner (no channel named), or one channel's directory
  channelBase.extend({ action: z.literal('channel-list'), channel: z.literal('') }),
  channelBase.extend({ action: z.literal('channel-people') }),
  // start linking a WhatsApp channel: a pairing code for `phone`, or a QR code without one
  channelBase.extend({ action: z.literal('channel-link'), phone: z.string().regex(/^\+?\d{0,20}$/) }),
]);
export type ChannelRequest = z.infer<typeof ChannelRequest>;

// What an agent asks about its own public URLs ([public], `agentlab expose`): the route is always the asking agent's
// (the disk the file is on); `name` and the rest are checked in full by the host (@agentlab/cluster's checkExpose). An
// expose waits for its owner's approval on the hub; an unexpose needs none.
const publicBase = z.object({
  id: z.string().regex(REQUEST_ID),
  name: z.string().min(1).max(64),
  at: z.number(),
});

export const PublicRequest = z.discriminatedUnion('action', [
  publicBase.extend({ action: z.literal('expose'), port: z.number().int(), path: z.string().max(100).optional() }),
  publicBase.extend({ action: z.literal('unexpose') }),
]);
export type PublicRequest = z.infer<typeof PublicRequest>;

// The `data` of an answer to a public request: the route's URL and where it stands.
export const PublicAnswer = z.object({
  name: z.string(),
  url: z.string().optional(),
  status: z.enum(['pending', 'approved', 'removed']),
  live: z.boolean(), // served now: approved, and the public side is ready
});
export type PublicAnswer = z.infer<typeof PublicAnswer>;

export const Request = z.discriminatedUnion('action', [CompanionRequest, ChannelRequest, PublicRequest]);
export type Request = z.infer<typeof Request>;
export type Action = Request['action'];

export function isChannelRequest(r: Request): r is ChannelRequest {
  return 'channel' in r;
}

export function isPublicRequest(r: Request): r is PublicRequest {
  return r.action === 'expose' || r.action === 'unexpose';
}

// What a request is about, as results and the hub's feed name it: its companion, its channel, or its public route
// (as `companion`: results keep one subject field for both).
export function subjectOf(r: Request): { companion: string; channel: string } {
  if (isPublicRequest(r)) return { companion: r.name, channel: '' };
  return isChannelRequest(r) ? { companion: '', channel: r.channel } : { companion: r.companion, channel: '' };
}

export const Result = z.object({
  id: z.string().regex(REQUEST_ID),
  action: z.string(),
  companion: z.string(),
  channel: z.string().default(''),
  ok: z.boolean(),
  message: z.string(),
  data: z.unknown().optional(), // a read's answer
  at: z.number(),
});
export type Result = z.infer<typeof Result>;

export function newRequestId(now = Date.now()): string {
  return `${String(now).padStart(13, '0')}-${randomBytes(4).toString('hex')}`;
}

export function requestFile(id: string): string {
  return `${id}.json`;
}

export function resultFile(id: string): string {
  return `${id}.json`;
}

// The agent's side: 0600 from creation (it may hold a secret), renamed into place so the watcher never reads half.
export function writeRequest(home: string, request: Request): string {
  const checked = Request.parse(request);
  const dir = join(home, REQUESTS_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, requestFile(checked.id));
  writeFileAtomic(path, JSON.stringify(checked), { mode: 0o600 });
  return path;
}

export type Parsed = { ok: true; request: Request } | { ok: false; id: string | undefined; why: string };

// The host's side: a file's name and bytes (read without following links) -> the request, or why not.
export function parseRequest(fileName: string, bytes: Uint8Array): Parsed {
  const id = fileName.endsWith('.json') ? fileName.slice(0, -5) : '';
  if (!REQUEST_ID.test(id)) return { ok: false, id: undefined, why: `not a request file: ${fileName}` };
  if (bytes.byteLength > MAX_REQUEST_BYTES) return { ok: false, id, why: 'the request is too large' };
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return { ok: false, id, why: 'the request is not JSON' };
  }
  const parsed = Request.safeParse(json);
  if (!parsed.success) return { ok: false, id, why: z.prettifyError(parsed.error) };
  if (parsed.data.id !== id) return { ok: false, id, why: 'the request id does not match its file name' };
  return { ok: true, request: parsed.data };
}

// A request as it may be logged or kept: a secret's value left out.
export function redacted(request: Request): Record<string, unknown> {
  if (request.action !== 'secret' && request.action !== 'channel-secret') return { ...request };
  const { value: _value, ...rest } = request;
  return rest;
}
