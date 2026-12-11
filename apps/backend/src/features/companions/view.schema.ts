// Each agent's own chats' tools and its companions, as the agent last sent them (docket.db).
import type { Tool } from '@agentlab/core/docket-model';
import type { WorkspaceRepo } from '@agentlab/core/docket-repo';
import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const agents = sqliteTable('agents', {
  id: text().primaryKey(),
  own: text({ mode: 'json' }).$type<Tool[]>().notNull(),
  repos: text({ mode: 'json' }).$type<WorkspaceRepo[]>().notNull().default([]), // its workspace's repositories
  linked: integer('linked_ms').notNull().default(0), // when it last sent them
});

export const companions = sqliteTable(
  'companions',
  {
    agent: text()
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    handle: text().notNull(),
    name: text().notNull(),
    tools: text({ mode: 'json' }).$type<Tool[]>().notNull(),
    bot: text().notNull().default(''),
  },
  (t) => [primaryKey({ columns: [t.agent, t.handle] }), index('companions_handle').on(t.handle)],
);
