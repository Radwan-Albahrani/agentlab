// Docket's MCP server, one session per agent chat (agent, thread and the companion it speaks for), fed one message at a
// time over the agent's link. A chat lists and calls only the tools of whom it speaks for, decided here on every
// message, and every tool runs with the agent's own scope.
import { TOOLS, type Tool } from '@agentlab/docket';
import { McpServer, type RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { AgentWho } from '../access.ts';
import { toolsOf } from '../companions.ts';
import { DocketError, type Ctx } from '../ctx.ts';
import { DEFS, WRITES } from './tools.ts';

export const INSTRUCTIONS =
  'Docket, the cluster’s issue tracker: the boards your owner gave you and the issues assigned to you. Issues are ' +
  'named by identifier (ENG-12). Read before you change: search_issues, get_issue, board_info. What you change shows ' +
  'under your name in the issue’s history. Merging, archiving and stopping work are people’s, on the hub.';
const MAX_SESSIONS = 500;
const ANSWER_MS = 60_000;

type Message = Record<string, unknown>;

// The SDK's transport for one session: a message in, the answer to it out.
class Relay implements Transport {
  onmessage?: (message: JSONRPCMessage) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  private readonly waiting = new Map<string, (message: JSONRPCMessage) => void>();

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
    } // notifications to the client (a changed tool list) have no way back: the next tools/list says it
    return Promise.resolve();
  }

  // One message; its answer, or null for a notification.
  handle(message: Message): Promise<JSONRPCMessage | null> {
    if (!('id' in message) || message['id'] === null || !('method' in message)) {
      this.onmessage?.(message as JSONRPCMessage);
      return Promise.resolve(null);
    }
    const id = JSON.stringify(message['id']);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new DocketError('Docket did not answer in time.', 504));
      }, ANSWER_MS);
      this.waiting.set(id, (answer) => {
        clearTimeout(timer);
        resolve(answer);
      });
      this.onmessage?.(message as JSONRPCMessage);
    });
  }
}

interface Session {
  relay: Relay;
  tools: Map<Tool, RegisteredTool>;
}

function text(value: unknown): string {
  return JSON.stringify(value);
}

export class Mcp {
  private readonly sessions = new Map<string, Session>();
  private readonly ctx: Ctx;

  constructor(ctx: Ctx) {
    this.ctx = ctx;
  }

  private async open(who: AgentWho): Promise<Session> {
    const server = new McpServer({ name: 'docket', version: '2' }, { instructions: INSTRUCTIONS });
    const tools = new Map<Tool, RegisteredTool>();
    for (const name of TOOLS) {
      const def = DEFS[name];
      const registered = server.registerTool(
        name,
        {
          title: def.title,
          description: def.description,
          inputSchema: def.input.shape,
          annotations: { readOnlyHint: !WRITES.has(name), destructiveHint: false },
        },
        async (args: Record<string, unknown>) => {
          // checked again here: the list a chat got may be older than its owner's last change
          if (!toolsOf(this.ctx, who.agent, who.companion).includes(name)) {
            const whom = who.companion ? `@${who.companion}` : `${who.agent}’s own chats`;
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `${name} is not one of your Docket tools: its owner has not enabled it for ${whom}.`,
                },
              ],
              isError: true,
            };
          }
          try {
            return { content: [{ type: 'text' as const, text: text(await def.run(this.ctx, who, args)) }] };
          } catch (error) {
            if (!(error instanceof DocketError)) this.ctx.log.error(`docket tool ${name} failed:`, error);
            const message = error instanceof DocketError ? error.message : 'That did not work.';
            return { content: [{ type: 'text' as const, text: message }], isError: true };
          }
        },
      );
      tools.set(name, registered);
    }
    const relay = new Relay();
    await server.connect(relay);
    return { relay, tools };
  }

  // One message from a chat of `who` (as the agent relays it) -> the answer, or null for a notification.
  async handle(who: AgentWho, thread: string, message: Message): Promise<Message | null> {
    const key = `${who.agent}\n${thread}\n${who.companion ?? ''}`;
    let session = this.sessions.get(key);
    if (session) this.sessions.delete(key);
    else session = await this.open(who);
    this.sessions.set(key, session); // newest last: the oldest go first past the cap
    for (const old of this.sessions.keys()) {
      if (this.sessions.size <= MAX_SESSIONS) break;
      this.sessions.delete(old);
    }
    const allowed = new Set(toolsOf(this.ctx, who.agent, who.companion));
    for (const [name, tool] of session.tools) {
      if (allowed.has(name) && !tool.enabled) tool.enable();
      if (!allowed.has(name) && tool.enabled) tool.disable();
    }
    return session.relay.handle(message);
  }
}
