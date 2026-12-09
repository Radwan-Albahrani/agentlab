// The local end of Docket's MCP server for the agent's chats. Claude Code and Codex start `docket-mcp` (stdio), which
// posts each message here on loopback with the agent's docket-mcp key and the chat's T3 thread. The chat speaks for
// the companion its thread is granted to (or for the agent); that goes along with the message over the Docket link,
// and the service offers and allows only that companion's tools (or the agent's own chats' set).
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { RELAY_PORT, THREAD_HEADER, UNREACHABLE } from '@agentlab/core/mcp';
import { readText, writeSecret } from '@agentlab/platform/files';
import { isRecord } from '@agentlab/platform/utils/json';
import type { ChannelsMcp } from '../../features/channels/index.ts';
import type { Ctx } from '../../entry/accounts/ctx.ts';
import { records as companions } from '../../features/companions/index.ts';
import { writeText } from '../../utils/files.ts';
import { shQuote } from '../../utils/shell.ts';
import { Effect } from 'effect';
import type { ChatsShape } from '../layers.ts';
import { keyMatches, type DocketLink } from '../../features/agent-link/index.ts';
import { errorText } from '@agentlab/platform/utils/text';

const NAME = 'docket'; // one of connectors.RESERVED
const RELAY = '/usr/local/bin/docket-mcp';
const CODEX_BEGIN = '# BEGIN agent-docket (managed by the Accounts app; edits are overwritten)';
const CODEX_END = '# END agent-docket';

// The agent's key (0600, made once): the relay sends it, so only this agent's chats reach its Docket tools.
export function ensureKey(ctx: Ctx): string {
  const found = (readText(ctx.paths.docketMcpKey) ?? '').trim();
  if (found) return found;
  const made = randomBytes(32).toString('hex');
  mkdirSync(dirname(ctx.paths.docketMcpKey), { recursive: true, mode: 0o700 }); // a new agent's first start
  writeSecret(ctx.paths.docketMcpKey, made);
  return made;
}

type Message = Record<string, unknown>;

function rpcError(msg: Message, message: string): Message | undefined {
  const id = msg['id'];
  if (id === undefined || id === null) return undefined;
  return { jsonrpc: '2.0', id, error: { code: UNREACHABLE, message } };
}

// Who chat `thread` speaks for, as its companion's handle (undefined: the agent itself); null when the chat may not be
// served (its companion was removed, has no record, or its grant is still being made).
export async function speaker(ctx: Ctx, owners: ChatsShape, thread: string): Promise<string | undefined | null> {
  const granted = await Effect.runPromise(owners.speaksFor(thread));
  if (granted === undefined) return null;
  if (granted === '') return (await Effect.runPromise(owners.bridged(thread))) ? null : undefined;
  return companions.find(ctx, granted)?.handle ?? null;
}

// This agent's key and one message, or why not (answered already).
function authed(ctx: Ctx, req: FastifyRequest, reply: FastifyReply): { msg: Message; thread: string } | undefined {
  const auth = req.headers.authorization ?? '';
  if (!auth.startsWith('Bearer ') || !keyMatches(ctx.paths.docketMcpKey, auth.slice(7))) {
    void reply.code(401).send({ error: "not this agent's key" });
    return undefined;
  }
  const msg: unknown = req.body;
  if (!isRecord(msg)) {
    void reply.code(400).send({ error: 'one message at a time' });
    return undefined;
  }
  const header = req.headers[THREAD_HEADER];
  return { msg, thread: (typeof header === 'string' ? header : '').trim() };
}

export function relayServer(ctx: Ctx, owners: ChatsShape, link: DocketLink, channels?: ChannelsMcp): FastifyInstance {
  const app = Fastify();
  // the channels tools are the agent's own chats' only: a companion never changes its owner's channels
  app.post('/mcp/channels', async (req, reply) => {
    const got = authed(ctx, req, reply);
    if (!got) return reply;
    const { msg, thread } = got;
    const who = await speaker(ctx, owners, thread);
    let out: Message | null | undefined;
    if (who !== undefined) out = rpcError(msg, "Channels are set up from your owner's own chats, not a companion's.");
    else if (!channels) out = rpcError(msg, 'The channels tools are not running here.');
    else out = await channels.handle(thread, msg);
    if (out === null || out === undefined) return reply.code(202).send();
    return reply.code(200).send(out);
  });
  app.post('/mcp', async (req, reply) => {
    const got = authed(ctx, req, reply);
    if (!got) return reply;
    const { msg, thread } = got;
    const who = await speaker(ctx, owners, thread);
    const client = link.client;
    let out: Message | null | undefined;
    if (who === null) out = rpcError(msg, "This chat's companion is gone or still starting: it has no Docket tools.");
    else if (!client) out = rpcError(msg, 'Docket is unreachable right now: try again in a minute.');
    else {
      try {
        out = (await client.mcp({ thread, ...(who ? { companion: who } : {}), message: msg })).message;
      } catch (error) {
        out = rpcError(msg, `Docket is unreachable: ${errorText(error)}`);
      }
    }
    if (out === null || out === undefined) return reply.code(202).send();
    return reply.code(200).send(out);
  });
  return app;
}

export async function listenRelay(app: FastifyInstance): Promise<void> {
  await app.listen({ host: '127.0.0.1', port: RELAY_PORT });
}

export interface Served {
  name: string;
  relay: string; // its stdio relay in the image
  begin: string;
  end: string;
  toolTimeoutS?: number; // Codex's default (60 s) is too short for a tool that waits on the host
}

export const DOCKET: Served = { name: NAME, relay: RELAY, begin: CODEX_BEGIN, end: CODEX_END };
export const CHANNELS: Served = {
  name: 'channels', // one of connectors.RESERVED
  relay: '/usr/local/bin/channels-mcp',
  begin: '# BEGIN agent-channels (managed by the Accounts app; edits are overwritten)',
  end: '# END agent-channels',
  toolTimeoutS: 360,
};

// The `docket` and `channels` servers in Claude Code (user scope) and Codex, through their relays; '' or what went
// wrong. The relays ship in the agent image only: without one (the host agent) its server is removed.
export async function register(ctx: Ctx, served: readonly Served[] = [DOCKET, CHANNELS]): Promise<string> {
  const why: string[] = [];
  for (const s of served) {
    const here = existsSync(s.relay);
    writeCodex(ctx, here, s);
    await ctx.sh.run(`claude mcp remove ${s.name} -s user`);
    if (!here) continue;
    const r = await ctx.sh.run(
      `claude mcp add-json ${s.name} ${shQuote(JSON.stringify({ type: 'stdio', command: s.relay }))} -s user`,
    );
    if (r.code) why.push(`Claude Code did not take the ${s.name} tools: ${r.out.slice(0, 200)}`);
  }
  return why.join('; ');
}

// Our block in Codex's config (or none); T3 hands a stdio server the chat's T3CODE_THREAD_ID, as the relay needs.
export function writeCodex(ctx: Ctx, add = true, s: Served = DOCKET): void {
  let text = existsSync(ctx.paths.codexConfig) ? (readText(ctx.paths.codexConfig) ?? '') : '';
  const start = text.indexOf(s.begin);
  const end = text.indexOf(s.end);
  if (start !== -1 && end !== -1) text = text.slice(0, start) + text.slice(end + s.end.length);
  else if (!add) return;
  if (add) {
    const timeout = s.toolTimeoutS ? `tool_timeout_sec = ${s.toolTimeoutS}\n` : '';
    const block = `${s.begin}\n[mcp_servers.${s.name}]\ncommand = ${JSON.stringify(s.relay)}\nstartup_timeout_sec = 60\n${timeout}${s.end}`;
    text = `${text.trim() ? `${text.trim()}\n\n` : ''}${block}\n`;
  } else text = text.trim() ? `${text.trim()}\n` : '';
  Bun.TOML.parse(text); // never write a config Codex can't read
  writeText(ctx.paths.codexConfig, text);
}
