// Docket's MCP server, one session per agent chat (agent, thread and the companion it speaks for), fed one message at a
// time over the agent's link. A chat lists and calls only the tools of whom it speaks for, decided here on every
// message, and every tool runs with the agent's own scope.
import type { Tool } from '@agentlab/core/docket-model';
import { Context, Effect, Layer } from 'effect';
import { DocketCtx } from '@/entry/docket/ctx.ts';
import type { Message } from '@/core/mcp-transport.ts';
import type { AgentWho } from '@/features/boards/index.ts';
import { DocketMcpMcp } from './mcp.ts';
import { listFor, openSession, type Session } from './utils/session.ts';

const MAX_SESSIONS = 500;

export interface DocketMcpApi {
  // one message from a chat of `who` (as the agent relays it) -> the answer, or null for a notification
  handle(who: AgentWho, thread: string, message: Message): Promise<Message | null>;
}

export class DocketMcpService extends Context.Service<DocketMcpService, DocketMcpApi>()(
  'agentlab/docket-mcp/DocketMcpService',
  {
    make: Effect.gen(function* docketMcp() {
      const ctx = yield* DocketCtx;
      const { defs } = yield* DocketMcpMcp;
      const sessions = new Map<string, Session>();
      return {
        handle: async (who, thread, message) => {
          const key = `${who.agent}\n${thread}\n${who.companion ?? ''}`;
          let session = sessions.get(key);
          if (session) sessions.delete(key);
          else session = await openSession(ctx, who, defs);
          sessions.set(key, session); // newest last: the oldest go first past the cap
          for (const old of sessions.keys()) {
            if (sessions.size <= MAX_SESSIONS) break;
            sessions.delete(old);
          }
          listFor(session, new Set<Tool>(ctx.companions.toolsOf(who.agent, who.companion)), defs);
          return session.transport.handle(message);
        },
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(DocketMcpMcp.layer));
}
