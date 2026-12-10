// The posts feature's table in companion.db (kept by the companion, read by the hub): the polls it runs. A column of the
// POLL_FIELDS list of @agentlab/platform/companion holds a poll's field (a nested value as JSON text); the migrations make
// the table, which this describes.
import { integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const polls = sqliteTable('polls', {
  id: text('id').primaryKey(),
  task: text('task').notNull(),
  open: integer('open', { mode: 'boolean' }).notNull(),
  closes: real('closes'),
  updated: real('updated'),
  closed: real('closed'),
  question: text('question'),
  channel: text('channel'),
  link: text('link'),
  multiple: integer('multiple'),
  options: text('options'),
});

export type PollInsert = typeof polls.$inferInsert;
