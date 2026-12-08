// The `channels` MCP server: the agent's own chats set up its owner's channels (their chat-app connections, run by their
// channels service) and which of its companions listen on each. Claude Code and Codex start `channels-mcp` (stdio),
// which posts each message to the relay here with the agent's key and the chat's T3 thread; a companion's chat gets no
// channels tools. The agent has no network path to the host, so every tool is a request file the host's watcher
// answers (@agentlab/platform/requests), and the host decides whose channels: always the agent's owner's.
import { readFileSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { adapter, ADAPTERS, isChatApp, sharable } from '@agentlab/core/chat-apps';
import { SECRETS } from '@agentlab/platform/cluster';
import { Trigger } from '@agentlab/core/channels';
import { newRequestId, Result, RESULTS_DIR, writeRequest, type ChannelRequest } from '@agentlab/platform/requests';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { CallToolResult, JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import * as companions from './companions.ts';
import type { Ctx } from './ctx.ts';

export const INSTRUCTIONS = [
  "Your owner's channels: their connections to chat apps (Slack, Telegram, WhatsApp, Discord), run by their channels " +
    'service. Companions listen on channels; the hub’s Channels page shows the same.',
  '- A bot app (Slack, Telegram, Discord) is a bot of its own: its channel holds exactly one companion and has no ' +
    'trigger words (people @mention it, DM it or reply to it). A new companion on a bot app gets a new channel.',
  '- A self app (WhatsApp) is the owner’s own account, shared: each companion on it has its own trigger word.',
  '- Secrets never go through you or a tool argument: ask with request_secret (delivery file) and pipe the file to ' +
    '`channel secret <channel> <key> < "$file"`, which checks the token with the app before it stores it.',
  '- After create and attach, wait_live says when the channel is live, or why not.',
].join('\n');

const READ_WAIT_MS = 30_000;
const CHANGE_WAIT_MS = 300_000; // agentctl changes the cluster and applies the stacks it touches
export const ANSWER_MS = CHANGE_WAIT_MS + 30_000;
const MAX_SESSIONS = 200;
const WAIT_LIVE_MAX_S = 110; // under the relay's own timeout; call it again to wait longer

// One request to the host and its answer; tests give a fake.
export type Ask = (request: ChannelRequest, waitMs: number) => Promise<Result>;

// The request as a file in the agent's home, its answer read (and removed: it may hold a QR code or the directory).
export function fileAsk(home: string, sleep = (ms: number) => Bun.sleep(ms)): Ask {
  return async (request, waitMs) => {
    const path = writeRequest(home, request);
    const answer = join(home, RESULTS_DIR, `${request.id}.json`);
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      let text: string;
      try {
        text = readFileSync(answer, 'utf8');
      } catch {
        await sleep(250);
        continue;
      }
      rmSync(answer, { force: true });
      return Result.parse(JSON.parse(text));
    }
    rmSync(path, { force: true }); // not taken: it never will be now
    return {
      id: request.id,
      action: request.action,
      companion: '',
      channel: request.channel,
      ok: false,
      message: `no answer from the host after ${Math.round(waitMs / 1000)} s (its watcher may be down)`,
      at: Date.now(),
    };
  };
}

// After a channel gave companion `name` its bot on the host: its record (by handle) names that bot, as `companion`
// does, so the bridge finds the record by its container.
export function botMade(ctx: Ctx, name: string): void {
  const p = companions.find(ctx, name) ?? companions.ofContainer(ctx, name);
  if (p && !p.container) companions.save(ctx, { id: p.id, container: name });
}

// --- what the host answers a list with (apps/host/src/watch/channel-reads.ts) ---------------------------------------

const Listed = z.array(
  z.object({
    id: z.string(),
    app: z.string(),
    label: z.string(),
    state: z.string().nullable(),
    reason: z.string().nullable(),
    detail: z.string(),
    linking: z.object({ state: z.string(), code: z.string(), qr: z.string(), error: z.string() }).nullable(),
    attached: z.array(
      z.object({
        companion: z.string(),
        yours: z.boolean(),
        name: z.string(),
        default: z.boolean(),
        triggers: z.array(z.string()),
        access: z.array(z.string()),
      }),
    ),
    secrets: z.record(z.string(), z.boolean()),
  }),
);
type Listed = z.infer<typeof Listed>;
type One = Listed[number];

// A bot app's channel holds one companion with no triggers; a self app's (the owner's own account) is shared.
const accountOf = (app: string): string => (isChatApp(app) ? adapter(app).account : '');
const isBot = (app: string): boolean => isChatApp(app) && !sharable(app);

// The secrets a person sets for a channel of `app`: never the ones agentctl makes.
export function secretsOf(app: string): { key: string; label: string; how: string; required: boolean }[] {
  if (!isChatApp(app)) return [];
  const { required, optional } = adapter(app).secrets;
  return [...required.map((k) => [k, true] as const), ...optional.map((k) => [k, false] as const)].flatMap(
    ([key, needed]) => {
      const entry = SECRETS[`channels/{channel}/${key}`];
      if (!entry || entry.generated) return [];
      return [{ key, label: entry.label.replace(/^Companion · /, ''), how: entry.how, required: needed }];
    },
  );
}

// A new channel's id from its label: a channel id's rules, made unique with a random tail (ids are cluster-wide).
export function newChannelId(label: string, app: string, tail = randomBytes(2).toString('hex')): string {
  const slug = label
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const base = (/^[a-z]/.test(slug) ? slug : `${app}-${slug}`).slice(0, 30).replace(/-+$/, '');
  return `${base}-${tail}`;
}

type Out = CallToolResult;

function ok(text: string, data?: unknown): Out {
  return { content: [{ type: 'text', text: data === undefined ? text : `${text}\n${JSON.stringify(data, null, 2)}` }] };
}

function refused(text: string): Out {
  return { content: [{ type: 'text', text }], isError: true };
}

const channelArg = z.string().describe('the channel id (list shows them)');
const companionArg = z.string().describe('one of your companions (its bot name)');

export class ChannelTools {
  private readonly ask: Ask;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly botMade: (companion: string) => void;

  // botMade: a companion's first channel gave it its bot on the host; its record names that bot.
  constructor(
    ask: Ask,
    sleep = (ms: number) => Bun.sleep(ms),
    now = () => Date.now(),
    botMade: (companion: string) => void = () => undefined,
  ) {
    this.ask = ask;
    this.sleep = sleep;
    this.now = now;
    this.botMade = botMade;
  }

  private base(channel: string): { id: string; channel: string; at: number } {
    return { id: newRequestId(), channel, at: Date.now() };
  }

  private async change(request: ChannelRequest, done: string): Promise<Out> {
    const answer = await this.ask(request, CHANGE_WAIT_MS);
    if (!answer.ok) return refused(answer.message);
    if (request.action === 'channel-attach' || request.action === 'channel-move') this.botMade(request.companion);
    return ok(`${done} ${answer.message}`.trim());
  }

  async listed(): Promise<Listed | string> {
    const answer = await this.ask({ ...this.base(''), action: 'channel-list', channel: '' }, READ_WAIT_MS);
    if (!answer.ok) return answer.message;
    const parsed = Listed.safeParse(answer.data);
    return parsed.success ? parsed.data : 'the host answered with something else than a channel list';
  }

  private async one(channel: string): Promise<One | string> {
    const all = await this.listed();
    if (typeof all === 'string') return all;
    return all.find((c) => c.id === channel) ?? `${channel} is not one of your owner's channels (list shows them)`;
  }

  apps(companion = 'companion', displayName = 'Companion'): Out {
    return ok(
      'The chat apps (setup: what the person does; secrets: set each with `channel secret <channel> <key>`, which ' +
        'checks it first; Slack: `companion manifest <companion>` gives the one-click app link):',
      ADAPTERS.map((a) => ({
        app: a.id,
        name: a.name,
        account: accountOf(a.id),
        about: a.words.about,
        secrets: secretsOf(a.id),
        setup: a.setup(companion, displayName),
      })),
    );
  }

  async list(): Promise<Out> {
    const all = await this.listed();
    return typeof all === 'string' ? refused(all) : ok(`${all.length} channels:`, all.map(shown));
  }

  async status(channel: string): Promise<Out> {
    const c = await this.one(channel);
    return typeof c === 'string' ? refused(c) : ok(say(c), shown(c));
  }

  async create(app: string, label: string): Promise<Out> {
    if (!isChatApp(app)) return refused(`app must be one of ${ADAPTERS.map((a) => a.id).join(', ')}`);
    const id = newChannelId(label, app);
    const answer = await this.ask({ ...this.base(id), action: 'channel-create', app, label }, CHANGE_WAIT_MS);
    if (!answer.ok) return refused(answer.message);
    const keys = secretsOf(app).filter((s) => s.required);
    const next = keys.length
      ? `Next: its secrets (${keys.map((s) => s.key).join(', ')}) with \`channel secret ${id} <key>\`, then attach.`
      : app === 'whatsapp'
        ? 'Next: whatsapp_link to link the phone, then attach.'
        : 'Next: attach.';
    return ok(`Created ${id} (${label}). ${next}`, { id, app, label, account: accountOf(app) });
  }

  async attach(
    channel: string,
    companion: string,
    opts: { name?: string; triggers?: string[]; default?: boolean; access?: string[] },
  ): Promise<Out> {
    const c = await this.one(channel);
    if (typeof c === 'string') return refused(c);
    const triggers = opts.triggers ?? [];
    if (isBot(c.app)) {
      if (triggers.length)
        return refused(`${c.id} is a bot channel: it has no trigger words (people @mention, DM or reply to it)`);
      const other = c.attached.find((a) => a.companion !== companion);
      if (other)
        return refused(
          `${c.id} is a bot channel and ${other.companion} is on it: one companion per bot channel ` +
            '(move swaps it; a new companion gets a new channel)',
        );
    }
    for (const t of triggers)
      if (!Trigger.safeParse(t).success) return refused(`'${t}': a trigger is a / and up to 30 letters or digits`);
    const request: ChannelRequest = {
      ...this.base(c.id),
      action: 'channel-attach',
      companion,
      name: opts.name ?? '',
      default: isBot(c.app) ? true : (opts.default ?? false),
      triggers,
      access: opts.access ?? [],
    };
    return this.change(request, `${companion} listens on ${c.id}.`);
  }

  async detach(channel: string, companion: string): Promise<Out> {
    return this.change({ ...this.base(channel), action: 'channel-detach', companion }, `${companion} left ${channel}.`);
  }

  async move(channel: string, companion: string): Promise<Out> {
    const c = await this.one(channel);
    if (typeof c === 'string') return refused(c);
    if (!isBot(c.app))
      return refused(`${c.id} is shared (the owner's own account): attach and detach companions there instead`);
    return this.change({ ...this.base(c.id), action: 'channel-move', companion }, `${c.id} is ${companion}'s now.`);
  }

  async rename(channel: string, label: string): Promise<Out> {
    return this.change({ ...this.base(channel), action: 'channel-rename', label }, `${channel} is "${label}" now.`);
  }

  async people(channel: string, query = ''): Promise<Out> {
    const answer = await this.ask({ ...this.base(channel), action: 'channel-people' }, READ_WAIT_MS);
    if (!answer.ok) return refused(answer.message);
    const data = answer.data as { people?: { id: string; name: string }[] } | undefined;
    const q = query.trim().toLowerCase();
    const found = (data?.people ?? []).filter((p) => !q || p.name.toLowerCase().includes(q) || p.id === query.trim());
    return ok(`${found.length} of ${answer.message}:`, { ...data, people: found.slice(0, 100) });
  }

  // Starts linking, then waits for the code or QR the service shows.
  async whatsappLink(channel: string, phone = ''): Promise<Out> {
    const digits = phone.replace(/[\s()-]/g, '');
    if (digits && !/^\+?\d{6,20}$/.test(digits)) return refused('phone: the full number with its country code');
    const answer = await this.ask({ ...this.base(channel), action: 'channel-link', phone: digits }, READ_WAIT_MS);
    if (!answer.ok) return refused(answer.message);
    const want = digits ? 'code' : 'qr';
    const deadline = this.now() + 30_000;
    while (this.now() < deadline) {
      const c = await this.one(channel);
      if (typeof c === 'string') return refused(c);
      if (c.state === 'live') return ok(`${c.id} is linked and live.`);
      const l = c.linking;
      if (l?.state === 'failed') return refused(`linking ${c.id} failed: ${l.error || 'no reason given'}`);
      if (l?.state === 'code' && want === 'code' && l.code)
        return ok(
          `Pairing code for ${c.id}: ${l.code}\nOn the phone: WhatsApp -> Settings -> Linked devices -> Link a ` +
            'device -> Link with phone number instead, and type the code. Then wait_live.',
        );
      if (l?.state === 'qr' && want === 'qr' && l.qr.startsWith('data:image/png;base64,'))
        return {
          content: [
            {
              type: 'text',
              text:
                `QR code for ${c.id}: scan it in WhatsApp -> Settings -> Linked devices -> Link a device (it renews ` +
                'every minute: call again if it expired). Then wait_live.',
            },
            { type: 'image', data: l.qr.slice('data:image/png;base64,'.length), mimeType: 'image/png' },
          ],
        };
      await this.sleep(1_000);
    }
    return refused(`${channel} showed no ${want === 'code' ? 'pairing code' : 'QR code'} in 30 s; try again`);
  }

  // Until the channel is live, or a state that waits on someone (the reason given), or the timeout.
  async waitLive(channel: string, timeoutS = 90): Promise<Out> {
    const deadline = this.now() + Math.min(Math.max(timeoutS, 5), WAIT_LIVE_MAX_S) * 1000;
    let last: One | string = '';
    while (this.now() < deadline) {
      last = await this.one(channel);
      if (typeof last === 'string') return refused(last);
      const set = last.secrets;
      const missing = secretsOf(last.app)
        .filter((s) => s.required && !set[s.key])
        .map((s) => s.key);
      if (last.state === 'live') return ok(`${last.id} is live.`, shown(last));
      if (last.state === 'failed') return refused(`${last.id} failed (${last.reason ?? 'no reason'}): ${last.detail}`);
      if (last.state === 'paused') return refused(`${last.id} is paused: the owner resumes it on the hub.`);
      if (last.state === 'unconfigured' && missing.length)
        return refused(`${last.id} waits for its secrets: ${missing.join(', ')} (\`channel secret ${last.id} <key>\`)`);
      if (last.state === 'pairing' && last.app === 'whatsapp' && !last.linking)
        return refused(`${last.id} waits to be linked to the phone: whatsapp_link.`);
      await this.sleep(3_000);
    }
    if (typeof last === 'string') return refused(`${channel}: no answer in time`);
    return refused(`${last.id} is not live yet: ${say(last)} Call wait_live again to keep waiting.`);
  }
}

function shown(c: One): unknown {
  return {
    ...c,
    account: accountOf(c.app),
    linking: c.linking ? { ...c.linking, qr: c.linking.qr ? '(QR image)' : '' } : null,
  };
}

function say(c: One): string {
  const who = c.attached.map((a) => a.companion).join(', ') || 'no companion';
  const state = c.state ?? 'unknown (its service is not answering)';
  return `${c.id} (${c.label}, ${c.app}): ${state}${c.reason ? ` (${c.reason})` : ''}${c.detail ? `: ${c.detail}` : ''}; ${who}.`;
}

// --- the MCP server over the relay -------------------------------------------------------------------------------

type Message = Record<string, unknown>;

// The SDK's transport for one session: a message in, the answer to it out.
class Relay implements Transport {
  onmessage?: (message: JSONRPCMessage) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  private readonly waiting = new Map<string, (message: JSONRPCMessage | null) => void>();

  start(): Promise<void> {
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.onclose?.();
    return Promise.resolve();
  }

  send(message: JSONRPCMessage): Promise<void> {
    const m = message as Message;
    if (('result' in m || 'error' in m) && 'id' in m) {
      const id = JSON.stringify(m['id']);
      this.waiting.get(id)?.(message);
      this.waiting.delete(id);
    }
    return Promise.resolve();
  }

  // One message; its answer, or null for a notification (or no answer in time).
  handle(message: Message): Promise<JSONRPCMessage | null> {
    if (!('id' in message) || message['id'] === null || !('method' in message)) {
      this.onmessage?.(message as JSONRPCMessage);
      return Promise.resolve(null);
    }
    const id = JSON.stringify(message['id']);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        resolve(null);
      }, ANSWER_MS);
      this.waiting.set(id, (answer) => {
        clearTimeout(timer);
        resolve(answer);
      });
      this.onmessage?.(message as JSONRPCMessage);
    });
  }
}

export function server(tools: ChannelTools): McpServer {
  const s = new McpServer({ name: 'channels', version: '1' }, { instructions: INSTRUCTIONS });
  const read = { readOnlyHint: true, destructiveHint: false };
  const write = { readOnlyHint: false, destructiveHint: false };
  s.registerTool(
    'apps',
    {
      description:
        'Each chat app: bot or self account, what it does, the secrets a channel of it needs and the setup steps the ' +
        'person follows. Give the companion to have its name in the steps.',
      inputSchema: { companion: z.string().optional(), display_name: z.string().optional() },
      annotations: read,
    },
    ({ companion, display_name }) => tools.apps(companion, display_name),
  );
  s.registerTool(
    'list',
    { description: "Your owner's channels: app, state, companions on each, secrets set.", annotations: read },
    () => tools.list(),
  );
  s.registerTool(
    'status',
    { description: "One channel's state and why.", inputSchema: { channel: channelArg }, annotations: read },
    ({ channel }) => tools.status(channel),
  );
  s.registerTool(
    'create',
    {
      description: 'A new channel on a chat app, named for the person (its label). Answers its id.',
      inputSchema: {
        app: z.enum(ADAPTERS.map((a) => a.id) as [string, ...string[]]),
        label: z.string().min(1).max(60).describe('the name the person knows it by, e.g. "Work Slack"'),
      },
      annotations: write,
    },
    ({ app, label }) => tools.create(app, label),
  );
  s.registerTool(
    'attach',
    {
      description:
        'A companion of yours listens on a channel. A bot channel takes one companion, no triggers. A shared (self) ' +
        'channel: its own trigger words (default /<companion>), optionally the default for what addresses nobody. ' +
        'access: people ids (people) who may give it work besides the owner. Again to change them.',
      inputSchema: {
        channel: channelArg,
        companion: companionArg,
        name: z.string().max(60).optional().describe('how it signs its messages where the app shows no sender'),
        triggers: z.array(z.string()).max(5).optional(),
        default: z.boolean().optional(),
        access: z.array(z.string()).max(200).optional(),
      },
      annotations: write,
    },
    ({ channel, companion, ...opts }) =>
      tools.attach(channel, companion, {
        ...(opts.name === undefined ? {} : { name: opts.name }),
        ...(opts.triggers === undefined ? {} : { triggers: opts.triggers }),
        ...(opts.default === undefined ? {} : { default: opts.default }),
        ...(opts.access === undefined ? {} : { access: opts.access }),
      }),
  );
  s.registerTool(
    'detach',
    {
      description: 'A companion stops listening on a channel.',
      inputSchema: { channel: channelArg, companion: companionArg },
      annotations: write,
    },
    ({ channel, companion }) => tools.detach(channel, companion),
  );
  s.registerTool(
    'move',
    {
      description: "A bot channel's one companion swapped for another of yours.",
      inputSchema: { channel: channelArg, companion: companionArg },
      annotations: write,
    },
    ({ channel, companion }) => tools.move(channel, companion),
  );
  s.registerTool(
    'rename',
    {
      description: "A channel's label (the person's name for it).",
      inputSchema: { channel: channelArg, label: z.string().min(1).max(40) },
      annotations: write,
    },
    ({ channel, label }) => tools.rename(channel, label),
  );
  s.registerTool(
    'whatsapp_link',
    {
      description:
        'Link a WhatsApp channel to the person’s phone: with phone (full number, country code), a pairing code they ' +
        'type on that phone; without, a QR image to scan from another screen.',
      inputSchema: { channel: channelArg, phone: z.string().max(32).optional() },
      annotations: write,
    },
    ({ channel, phone }) => tools.whatsappLink(channel, phone),
  );
  s.registerTool(
    'wait_live',
    {
      description: `Waits until the channel is live, or says what it waits on (secrets, a phone link, a failure). At most ${WAIT_LIVE_MAX_S} s a call.`,
      inputSchema: { channel: channelArg, timeout_s: z.number().int().min(5).max(WAIT_LIVE_MAX_S).optional() },
      annotations: read,
    },
    ({ channel, timeout_s }) => tools.waitLive(channel, timeout_s),
  );
  s.registerTool(
    'people',
    {
      description: "Who is on a channel (its app's directory), for access picks; query filters by name.",
      inputSchema: { channel: channelArg, query: z.string().optional() },
      annotations: read,
    },
    ({ channel, query }) => tools.people(channel, query),
  );
  return s;
}

// One session per chat (thread), newest kept past the cap.
export class ChannelsMcp {
  private readonly sessions = new Map<string, Relay>();
  private readonly tools: ChannelTools;

  constructor(tools: ChannelTools) {
    this.tools = tools;
  }

  async handle(thread: string, message: Message): Promise<JSONRPCMessage | null> {
    let relay = this.sessions.get(thread);
    if (relay) this.sessions.delete(thread);
    else {
      relay = new Relay();
      await server(this.tools).connect(relay);
    }
    this.sessions.set(thread, relay);
    for (const old of this.sessions.keys()) {
      if (this.sessions.size <= MAX_SESSIONS) break;
      this.sessions.delete(old);
    }
    return relay.handle(message);
  }
}
