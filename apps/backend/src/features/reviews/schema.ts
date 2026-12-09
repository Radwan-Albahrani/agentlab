// The reviews feature's two tables, each in the database of the process that keeps it: runs.db's handovers (a pull request
// handed to the owner's companion to review, kept by the agent's Accounts) and companion.db's reviews (the pull request
// a review task reviews and what it published, kept by the companion). Both are made by their database's migrations.
import type { Json } from '@agentlab/platform/companion/tables';
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { HANDOVER_STATES } from './handover.machine.ts';

// The pull request a review task reviews and what it published: one per review task (its task's row, which it goes with,
// is in the migration's foreign key).
export const reviews = sqliteTable('reviews', {
  taskId: text('task_id').primaryKey(),
  reviewId: text('review_id'),
  repo: text('repo'),
  number: integer('number'),
  url: text('url'),
  head: text('head'),
  installation: integer('installation'),
  rereview: text('rereview'),
  author: text('author'),
  title: text('title'),
  askedBy: text('asked_by', { mode: 'json' }).$type<string[]>(),
  published: text('published'),
  summary: text('summary'),
  plan: text('plan', { mode: 'json' }).$type<Json>(),
  counts: text('counts', { mode: 'json' }).$type<Json>(),
  detail: text('detail', { mode: 'json' }).$type<Json>(),
});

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
