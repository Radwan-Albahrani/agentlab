// runs.db's waits: a stopped chat waiting for a usage limit's reset, a busy model, a new sign-in or another try at its
// worktree setup. The wait is kept here; its resume job is only its timer, so a cancelled nudge never ends the wait.
import { check, index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { oneOf } from '@agentlab/platform/db';
import { WAIT_STATES } from './machine.ts';

export const waits = sqliteTable(
  'waits',
  {
    t3RunId: text('t3_run_id').primaryKey(), // the stopped T3 run: one wait each
    threadId: text('thread_id').notNull(),
    stoppedMs: integer('stopped_ms').notNull(),
    resetsMs: integer('resets_ms'), // when the limit resets, when anything said
    dueMs: integer('due_ms').notNull(), // when "continue" goes, or a sign-in's wait gives up
    state: text('state', { enum: WAIT_STATES }).notNull().default('waiting'), // its machine's (machine.ts)
    updatedMs: integer('updated_ms').notNull(),
    // setup: a failed worktree setup to retry; its t3_run_id names the failed try (utils/ids.ts)
    why: text('why', { enum: ['limit', 'retry', 'signin', 'offline', 'setup'] })
      .notNull()
      .default('limit'),
  },
  (t) => [
    index('waits_due').on(t.state, t.dueMs),
    index('waits_thread').on(t.threadId),
    check('waits_state', oneOf('state', WAIT_STATES)),
  ],
);

export type Wait = typeof waits.$inferSelect;
