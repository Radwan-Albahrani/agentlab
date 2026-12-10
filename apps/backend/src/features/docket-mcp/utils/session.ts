// One MCP session of an agent's chat: the SDK's server with every tool registered, switched on or off by whom the chat
// speaks for. A tool is checked again when it runs: the list a chat got may be older than its owner's last change.
import type { Tool } from '@agentlab/core/docket-model';
import { McpServer, type RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { DocketError, type Ctx } from '@/entry/docket/ctx.ts';
import { SessionTransport } from '@/core/mcp-transport.ts';
import type { AgentWho } from '@/features/boards/index.ts';
import { INSTRUCTIONS } from './instructions.ts';
import { finished, granted, writes, type Def } from './tool.ts';

export interface Session {
  transport: SessionTransport;
  tools: Map<string, RegisteredTool>;
}

const ANSWER_MS = 60_000;
const text = (value: unknown): string => JSON.stringify(value);

// An answer that never came is a refusal the agent's link reports, not a silence.
const unanswered = (): never => {
  throw new DocketError('Docket did not answer in time.', 504);
};

export async function openSession(ctx: Ctx, who: AgentWho, defs: Record<string, Def>): Promise<Session> {
  const server = new McpServer({ name: 'docket', version: '2' }, { instructions: INSTRUCTIONS });
  const tools = new Map<string, RegisteredTool>();
  for (const [name, def] of Object.entries(defs)) {
    const registered = server.registerTool(
      name,
      {
        title: def.title,
        description: def.description,
        inputSchema: def.input.shape,
        annotations: { readOnlyHint: !writes(def), destructiveHint: false },
      },
      async (args: Record<string, unknown>) => {
        const grants = new Set<Tool>(ctx.companions.toolsOf(who.agent, who.companion));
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
          return { content: [{ type: 'text' as const, text: text(await finished(def.run(ctx, who, args, grants))) }] };
        } catch (error) {
          if (!(error instanceof DocketError)) ctx.log.error(`docket tool ${name} failed:`, error);
          const message = error instanceof DocketError ? error.message : 'That did not work.';
          return { content: [{ type: 'text' as const, text: message }], isError: true };
        }
      },
    );
    tools.set(name, registered);
  }
  const transport = new SessionTransport(ANSWER_MS, unanswered);
  await server.connect(transport);
  return { transport, tools };
}

// The session's tools as the chat's grants list them now.
export function listFor(session: Session, grants: ReadonlySet<Tool>, defs: Record<string, Def>): void {
  for (const [name, tool] of session.tools) {
    const on = defs[name] !== undefined && granted(defs[name], grants);
    if (on && !tool.enabled) tool.enable();
    if (!on && tool.enabled) tool.disable();
  }
}
