// runs.db's mentions: a companion's @mention run, its chat and its machine's snapshot.
import { index, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { MENTION_STATES, type MentionContext } from './machine.ts';

// A companion's @mention run: its chat, so a reply in the same thread to the same companion goes on there.
export const mentions = sqliteTable(
  'mentions',
  {
    mentionId: text('mention_id').primaryKey(),
    issue: text('issue').notNull(), // its identifier
    root: text('root').notNull(), // the thread's first comment
    companion: text('companion').notNull(), // the handle asked; '' for the agent itself
    thread: text('thread').notNull().default(''),
    state: text('state', { enum: MENTION_STATES }).notNull(), // its machine's (machine.ts)
    context: text('context', { mode: 'json' }).$type<MentionContext>(), // ...and its context; null on a row from before
    at: real('at').notNull(),
  },
  (t) => [index('mentions_state').on(t.state)],
);

export type MentionRow = typeof mentions.$inferSelect;
