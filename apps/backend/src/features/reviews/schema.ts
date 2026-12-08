// runs.db's handovers: a pull request handed to the owner's companion to review.
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { HANDOVER_STATES } from './handover.machine.ts';

// A pull request handed to the owner's companion to review as its GitHub App (bridge handovers/handBack).
export const handovers = sqliteTable(
  'handovers',
  {
    id: text('id').primaryKey(), // run, attempt, kind and round: handing the same one back twice is a no-op
    runId: text('run_id').notNull(), // a run's id, or watch-<id> for a watch's review: no foreign key
    kind: text('kind', { enum: ['review'] }).notNull(), // review only: merges are the owner's, never a GitHub App's
    repo: text('repo').notNull(),
    number: integer('number').notNull(),
    state: text('state', { enum: HANDOVER_STATES }).notNull(), // its machine's (handover.machine.ts)
    verdict: text('verdict').notNull().default(''),
    summary: text('summary').notNull().default(''),
    url: text('url').notNull().default(''),
    head: text('head').notNull().default(''), // the commit its review was published at ('' : unknown)
    problem: text('problem').notNull().default(''),
    createdMs: integer('created_ms').notNull(),
    takenMs: integer('taken_ms'),
    taker: text('taker'), // the companion that took it: only it answers it
    answeredMs: integer('answered_ms'),
  },
  (t) => [index('handovers_run').on(t.runId, t.state), index('handovers_pr').on(t.repo, t.number)],
);

export type Handover = typeof handovers.$inferSelect;
export type NewHandover = typeof handovers.$inferInsert;
