// The `channels` MCP server: the agent's own chats set up its owner's channels (their chat-app connections, run by their
// channels service) and which of its companions listen on each. Claude Code and Codex start `channels-mcp` (stdio),
// which posts each message to the relay here with the agent's key and the chat's T3 thread; a companion's chat gets no
// channels tools. The agent has no network path to the host, so every tool is a request file the host's watcher
// answers (@agentlab/platform/requests), and the host decides whose channels: always the agent's owner's.
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ADAPTERS, isChatApp } from '@agentlab/core/chat-apps';
import { triggerProblem } from '@agentlab/core/channels';
import { newRequestId, Result, RESULTS_DIR, writeRequest, type ChannelRequest } from '@agentlab/platform/requests';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { CallToolResult, JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import {
  accountOf,
  ANSWER_MS,
  CHANGE_WAIT_MS,
  isBot,
  Listed,
  newChannelId,
  READ_WAIT_MS,
  say,
  secretsOf,
  shown,
  WAIT_LIVE_MAX_S,
  type One,
} from './utils/setup.ts';
import { server } from './utils/server.ts';

const MAX_SESSIONS = 200;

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
type Out = CallToolResult;

function ok(text: string, data?: unknown): Out {
  return { content: [{ type: 'text', text: data === undefined ? text : `${text}\n${JSON.stringify(data, null, 2)}` }] };
}

function refused(text: string): Out {
  return { content: [{ type: 'text', text }], isError: true };
}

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
    const bad = triggerProblem(triggers);
    if (bad) return refused(bad);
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
