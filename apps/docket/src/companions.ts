// Each agent's companions as Docket knows them (handle, name, tools, bot) and the tools of the agent's own chats: the
// agent sends them over its link on connect and on every change. Their role, prompt and model stay on the agent.
import { TOOLS, type Tool } from '@agentlab/docket';
import { and, eq, inArray } from 'drizzle-orm';
import type { Ctx } from './ctx.ts';
import { agents, companions } from './db/schema.ts';

export interface CompanionInput {
  handle: string;
  displayName: string;
  tools: Tool[];
  bot: string;
}

function ordered(tools: readonly Tool[]): Tool[] {
  return TOOLS.filter((t) => tools.includes(t));
}

export function setCompanions(ctx: Ctx, agent: string, own: Tool[], list: CompanionInput[]): void {
  const row = { id: agent, own: ordered(own), linked: ctx.now() };
  ctx.db.transaction((tx) => {
    tx.insert(agents).values(row).onConflictDoUpdate({ target: agents.id, set: row }).run();
    tx.delete(companions).where(eq(companions.agent, agent)).run();
    for (const c of list) {
      tx.insert(companions)
        .values({ agent, handle: c.handle, name: c.displayName, tools: ordered(c.tools), bot: c.bot })
        .onConflictDoNothing()
        .run();
    }
  });
}

// The tools a chat of `agent` gets: its companion's (a removed one gets none), or the agent's own chats' set. An agent
// that never sent its sets gets the read tools only.
export function toolsOf(ctx: Ctx, agent: string, companion?: string): Tool[] {
  if (companion) {
    const row = ctx.db
      .select()
      .from(companions)
      .where(and(eq(companions.agent, agent), eq(companions.handle, companion)))
      .get();
    return row ? row.tools : [];
  }
  const row = ctx.db.select().from(agents).where(eq(agents.id, agent)).get();
  return row ? row.own : ['search_issues', 'get_issue', 'board_info'];
}

export function companionsOf(ctx: Ctx, agentIds: string[]) {
  if (!agentIds.length) return [];
  return ctx.db
    .select()
    .from(companions)
    .where(inArray(companions.agent, agentIds))
    .all()
    .map((c) => ({ agent: c.agent, handle: c.handle, name: c.name, tools: c.tools, bot: c.bot }))
    .sort((a, b) => a.agent.localeCompare(b.agent) || a.handle.localeCompare(b.handle));
}

export function agentSets(ctx: Ctx, agentIds: string[]) {
  return agentIds.map((id) => {
    const row = ctx.db.select().from(agents).where(eq(agents.id, id)).get();
    return { agent: id, own: row?.own ?? [], linked: row !== undefined };
  });
}
