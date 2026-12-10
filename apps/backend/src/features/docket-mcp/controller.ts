// The local end of Docket's MCP server for the agent's chats. Claude Code and Codex start `docket-mcp` (stdio), which
// posts each message here on loopback with the agent's docket-mcp key and the chat's T3 thread. The chat speaks for
// the companion its thread is granted to (or for the agent); that goes along with the message over the Docket link,
// and the service offers and allows only that companion's tools (or the agent's own chats' set). The channels tools
// come the same way, to their own route, and are the agent's own chats' only.
import { THREAD_HEADER } from '@agentlab/core/mcp';
import { isRecord } from '@agentlab/platform/utils/json';
import { errorText } from '@agentlab/platform/utils/text';
import { Effect, type Context } from 'effect';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Ctx } from '@/entry/accounts/ctx.ts';
import { keyMatches } from '@/utils/key.ts';
import type { Message } from '@/utils/mcp-transport.ts';
import type { DocketLink } from '@/features/agent-link/index.ts';
import type { ChatsService } from '@/features/chats/index.ts';
import { records as companions } from '@/features/companions/index.ts';
import { rpcError } from './utils/rpc-error.ts';

// What the relay asks of the chats: whom a thread speaks for.
export type Owners = Pick<Context.Service.Shape<typeof ChatsService>, 'speaksFor' | 'bridged'>;

// The channels tools' side: one message of a chat, the answer (null or undefined: none).
export interface ChannelsRelay {
  handle(thread: string, message: Message): Promise<Message | null | undefined>;
}

export class RelayController {
  private readonly ctx: Ctx;
  private readonly owners: Owners;
  private readonly link: DocketLink;
  private readonly channels: ChannelsRelay | undefined;

  constructor(ctx: Ctx, owners: Owners, link: DocketLink, channels?: ChannelsRelay) {
    this.ctx = ctx;
    this.owners = owners;
    this.link = link;
    this.channels = channels;
  }

  // Who chat `thread` speaks for, as its companion's handle (undefined: the agent itself); null when the chat may not
  // be served (its companion was removed, has no record, or its grant is still being made).
  async speaker(thread: string): Promise<string | undefined | null> {
    const granted = await Effect.runPromise(this.owners.speaksFor(thread));
    if (granted === undefined) return null;
    if (granted === '') return (await Effect.runPromise(this.owners.bridged(thread))) ? null : undefined;
    return companions.find(this.ctx, granted)?.handle ?? null;
  }

  // This agent's key and one message, or why not (answered already).
  private authed(req: FastifyRequest, reply: FastifyReply): { msg: Message; thread: string } | undefined {
    const auth = req.headers.authorization ?? '';
    if (!auth.startsWith('Bearer ') || !keyMatches(this.ctx.paths.docketMcpKey, auth.slice(7))) {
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

  private answer(reply: FastifyReply, out: Message | null | undefined): FastifyReply {
    if (out === null || out === undefined) return reply.code(202).send();
    return reply.code(200).send(out);
  }

  // The channels tools are the agent's own chats' only: a companion never changes its owner's channels.
  private async channelsOut(msg: Message, thread: string): Promise<Message | null | undefined> {
    if ((await this.speaker(thread)) !== undefined)
      return rpcError(msg, "Channels are set up from your owner's own chats, not a companion's.");
    if (!this.channels) return rpcError(msg, 'The channels tools are not running here.');
    return this.channels.handle(thread, msg);
  }

  private async docketOut(msg: Message, thread: string): Promise<Message | null | undefined> {
    const who = await this.speaker(thread);
    const client = this.link.client;
    if (who === null) return rpcError(msg, "This chat's companion is gone or still starting: it has no Docket tools.");
    if (!client) return rpcError(msg, 'Docket is unreachable right now: try again in a minute.');
    try {
      return (await client.mcp({ thread, ...(who ? { companion: who } : {}), message: msg })).message;
    } catch (error) {
      return rpcError(msg, `Docket is unreachable: ${errorText(error)}`);
    }
  }

  register(app: FastifyInstance): void {
    app.post('/mcp/channels', async (req, reply) => {
      const got = this.authed(req, reply);
      return got ? this.answer(reply, await this.channelsOut(got.msg, got.thread)) : reply;
    });
    app.post('/mcp', async (req, reply) => {
      const got = this.authed(req, reply);
      return got ? this.answer(reply, await this.docketOut(got.msg, got.thread)) : reply;
    });
  }
}
