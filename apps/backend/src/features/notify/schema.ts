// The notes waiting for the hub in runs.db: each until the hub takes it and says what came of it, kept a day either way
// (the hourly limits count them).
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { jsonColumn } from '@agentlab/platform/utils/json-column';
import { Outcome } from '@agentlab/core/notify';

export const agentNotes = sqliteTable(
  'agent_notes',
  {
    id: text('id').primaryKey(),
    thread: text('thread').notNull(),
    title: text('title').notNull(),
    text: text('text').notNull(),
    urgent: integer('urgent', { mode: 'boolean' }).notNull(),
    quiet: integer('quiet', { mode: 'boolean' }).notNull(),
    link: text('link').notNull(),
    createdMs: integer('created_ms').notNull(),
    outcome: jsonColumn('outcome', Outcome), // null until the hub takes it
  },
  (t) => [index('agent_notes_created').on(t.createdMs)],
);
