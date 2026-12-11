// The posts feature's table in companion.db (kept by the companion, read by the hub): the polls it runs. A column of the
// POLL_FIELDS list of @agentlab/platform/companion holds a poll's field (a nested value as JSON text); the migrations make
// the table, which this describes.
import { secondsMs } from '@agentlab/platform/utils/seconds-column';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const polls = sqliteTable('polls', {
  id: text('id').primaryKey(),
  task: text('task').notNull(),
  open: integer('open', { mode: 'boolean' }).notNull(),
  closes: secondsMs('closes_ms'),
  updated: secondsMs('updated_ms'),
  closed_ms: integer('closed_ms'), // POLL_FIELDS' (columns.ts), which turns the record's seconds into ms
  question: text('question'),
  channel: text('channel'),
  link: text('link'),
  multiple: integer('multiple'),
  options: text('options'),
});

export type PollInsert = typeof polls.$inferInsert;
