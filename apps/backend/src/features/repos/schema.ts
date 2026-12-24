// The repositories the owner asked to add, in runs.db: what became of each, so a restart carries on.
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { ADD_STATES } from '@agentlab/core/first-day';

export const repoAdds = sqliteTable('repo_adds', {
  repo: text('repo').primaryKey(), // owner/name
  state: text('state', { enum: ADD_STATES }).notNull(),
  why: text('why').notNull().default(''), // why it failed
  atMs: integer('at_ms').notNull(), // when it was asked for
});
