// Docket's MCP server, one session per agent chat (agent, thread and the companion it speaks for), fed one message at a
// time over the agent's link. A chat lists and calls only the tools of whom it speaks for, decided here on every
// message, and every tool runs with the agent's own scope.
import type { Tool } from '@agentlab/core/docket-model';
import { McpServer, type RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { DocketError, type Ctx } from '../../entry/docket/ctx.ts';
import type { AgentWho } from '../../features/boards/index.ts';
import { DEFS, granted, writes } from './tools.ts';

export const INSTRUCTIONS = [
  'Docket is the cluster’s issue tracker and works like Linear. You see the boards your owner gave you (list_boards) ' +
    'and the issues assigned to you. Issues are named by identifier (ENG-12; one synced with Linear keeps its Linear key).',
  '- Read before you act: get_issue returns the whole issue in one call: status, people, relations, sub-issues, ' +
    'links and PRs, the agent run, comment threads and recent history. list_issues and list_my_issues find issues; ' +
    'list_statuses, list_labels, list_projects, list_cycles and list_members give the names fields take.',
  '- A status has a type: backlog, unstarted, started, completed or canceled. Completed and canceled (duplicates ' +
    'too) are closed: never start or work on a closed issue; a person reopens it.',
  '- An issue blocked by an open issue (waiting_on) is not yours to start: say so, or work on its blocker.',
  '- Relations are Linear’s: blocks / blocked by, related, duplicate of / duplicated by; a parent has sub-issues. ' +
    'Cycles, milestones and Linear-only people come from Linear and are read-only.',
  '- Priority: 1 urgent, 2 high, 3 medium, 4 low, 0 none.',
  '- start_work assigns the issue to you and puts it in Ready; the board’s pipeline runs it. While an agent works ' +
    'on an issue only its owner moves it.',
  '- What you change or say shows under your name in the issue’s history. Merging, archiving, deleting and ' +
    'stopping runs are people’s, on the hub.',
].join('\n');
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
  tools: Map<string, RegisteredTool>;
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
    const tools = new Map<string, RegisteredTool>();
    for (const [name, def] of Object.entries(DEFS)) {
      const registered = server.registerTool(
        name,
        {
          title: def.title,
          description: def.description,
          inputSchema: def.input.shape,
          annotations: { readOnlyHint: !writes(def), destructiveHint: false },
        },
        async (args: Record<string, unknown>) => {
          // checked again here: the list a chat got may be older than its owner's last change
          const grants = new Set<Tool>(this.ctx.companions.toolsOf(who.agent, who.companion));
          if (!granted(def, grants)) {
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
            return { content: [{ type: 'text' as const, text: text(await def.run(this.ctx, who, args, grants)) }] };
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
    const grants = new Set<Tool>(this.ctx.companions.toolsOf(who.agent, who.companion));
    for (const [name, tool] of session.tools) {
      const on = DEFS[name] !== undefined && granted(DEFS[name], grants);
      if (on && !tool.enabled) tool.enable();
      if (!on && tool.enabled) tool.disable();
    }
    return session.relay.handle(message);
  }
}
