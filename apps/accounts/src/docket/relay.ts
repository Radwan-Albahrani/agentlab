// The local end of Docket's MCP server for the agent's chats. Claude Code and Codex start `docket-mcp` (stdio), which
// posts each message here on loopback with the agent's docket-mcp key and the chat's T3 thread. The chat speaks for
// the companion its thread is granted to (or for the agent); that goes along with the message over the Docket link,
// and the service offers and allows only that companion's tools (or the agent's own chats' set).
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { RELAY_PORT, THREAD_HEADER, UNREACHABLE } from '@agentlab/contracts/mcp';
import { writeSecret } from '@agentlab/files';
import type { Ctx } from '../ctx.ts';
import * as companions from '../companions.ts';
import { isRecord, readText, writeText } from '../files.ts';
import { shQuote } from '../shell.ts';
import type { Grants } from './grants.ts';
import { keyMatches } from './link.ts';
import type { DocketLink } from './link.ts';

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
// served (its companion was removed, or its grant is still being made).
export async function speaker(ctx: Ctx, grants: Grants, thread: string): Promise<string | undefined | null> {
  const granted = await grants.grantOf(thread);
  if (granted === undefined) return null;
  if (granted === '') return undefined;
  return companions.find(ctx, granted)?.handle ?? null;
}

export function relayServer(ctx: Ctx, grants: Grants, link: DocketLink): FastifyInstance {
  const app = Fastify();
  app.post('/mcp', async (req, reply) => {
    const auth = req.headers.authorization ?? '';
    if (!auth.startsWith('Bearer ') || !keyMatches(ctx.paths.docketMcpKey, auth.slice(7))) {
      return reply.code(401).send({ error: "not this agent's key" });
    }
    const msg: unknown = req.body;
    if (!isRecord(msg)) return reply.code(400).send({ error: 'one message at a time' });
    const header = req.headers[THREAD_HEADER];
    const thread = (typeof header === 'string' ? header : '').trim();
    const who = await speaker(ctx, grants, thread);
    const client = link.client;
    let out: Message | null | undefined;
    if (who === null) out = rpcError(msg, "This chat's companion is gone or still starting: it has no Docket tools.");
    else if (!client) out = rpcError(msg, 'Docket is unreachable right now: try again in a minute.');
    else {
      try {
        out = (await client.mcp({ thread, ...(who ? { companion: who } : {}), message: msg })).message;
      } catch (error) {
        out = rpcError(msg, `Docket is unreachable: ${error instanceof Error ? error.message : String(error)}`);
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

// The `docket` server in Claude Code (user scope) and Codex, through the relay; '' or what went wrong. The relay ships
// in the agent image only: without it (the host agent, which has no Docket of its own) the server is removed.
export async function register(ctx: Ctx, relay = RELAY): Promise<string> {
  const here = existsSync(relay);
  writeCodex(ctx, here, relay);
  await ctx.sh.run(`claude mcp remove ${NAME} -s user`);
  if (!here) return '';
  const r = await ctx.sh.run(
    `claude mcp add-json ${NAME} ${shQuote(JSON.stringify({ type: 'stdio', command: relay }))} -s user`,
  );
  return r.code ? `Claude Code did not take the docket tools: ${r.out.slice(0, 200)}` : '';
}

// Our block in Codex's config (or none); T3 hands a stdio server the chat's T3CODE_THREAD_ID, as the relay needs.
export function writeCodex(ctx: Ctx, add = true, relay = RELAY): void {
  let text = existsSync(ctx.paths.codexConfig) ? (readText(ctx.paths.codexConfig) ?? '') : '';
  const start = text.indexOf(CODEX_BEGIN);
  const end = text.indexOf(CODEX_END);
  if (start !== -1 && end !== -1) text = text.slice(0, start) + text.slice(end + CODEX_END.length);
  else if (!add) return;
  if (add) {
    const block = `${CODEX_BEGIN}\n[mcp_servers.${NAME}]\ncommand = ${JSON.stringify(relay)}\nstartup_timeout_sec = 60\n${CODEX_END}`;
    text = `${text.trim() ? `${text.trim()}\n\n` : ''}${block}\n`;
  } else text = text.trim() ? `${text.trim()}\n` : '';
  Bun.TOML.parse(text); // never write a config Codex can't read
  writeText(ctx.paths.codexConfig, text);
}
