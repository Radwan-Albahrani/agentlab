// runs.db's Docket runs: each run's record and the effects its moves owe (the agent owns a run's execution).
import { sql } from 'drizzle-orm';
import { check, index, integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { RESUME_TO, STOP_CAUSES, type ResumeTo, type StopCause } from '@agentlab/core/docket-model';
import { oneOf } from '@agentlab/platform/db';
import { EFFECT_LANES, EFFECT_STATES, type Owed } from './utils/owed.ts';

export { RESUME_TO, STOP_CAUSES, type ResumeTo, type StopCause };

// A Docket pipeline run in this agent: the service's dispatch and the machine's persisted snapshot.
export const runs = sqliteTable(
  'runs',
  {
    runId: text('run_id').primaryKey(),
    dispatch: text('dispatch', { mode: 'json' }).$type<unknown>().notNull(), // toAgent.startRun's input
    saved: text('saved', { mode: 'json' }).$type<unknown>().notNull(), // the machine's stage and context
    facts: text('facts', { mode: 'json' }).$type<unknown>().notNull(), // its chats, plan, pull request, notes
    stage: text('stage').notNull(),
    resumeTo: text('resume_to', { enum: RESUME_TO }).notNull().default(''),
    stopCause: text('stop_cause', { enum: STOP_CAUSES }).notNull().default(''),
    stopBy: text('stop_by').notNull().default(''), // the person (email) or the service that ended it
    updatedMs: integer('updated_ms').notNull(),
  },
  (t) => [
    index('runs_updated').on(t.updatedMs),
    index('runs_open').on(t.stage).where(sql.raw(`stage not in ('merged', 'stopped', 'failed')`)),
    check('runs_resume_to', oneOf('resume_to', RESUME_TO)),
    check('runs_stop_cause', oneOf('stop_cause', STOP_CAUSES)),
  ],
);

// What a Docket run's moves owe, kept until done (utils/effects.ts): saved with the move that owes it, so a
// restart between deciding and doing does it then; each is idempotent under its key. A lane's rows are done in id order.
export const effects = sqliteTable(
  'effects',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    runId: text('run_id')
      .notNull()
      .references(() => runs.runId, { onDelete: 'cascade' }),
    key: text('key').notNull().unique(), // the effect's own: T3's command and message ids, Docket's report seq
    lane: text('lane', { enum: EFFECT_LANES }).notNull(),
    effect: text('effect', { mode: 'json' }).$type<Owed>().notNull(),
    state: text('state', { enum: EFFECT_STATES }).notNull(),
    tries: integer('tries').notNull().default(0),
    due: real('due').notNull().default(0), // not before (epoch s)
    why: text('why').notNull().default(''), // the last try's failure
    at: real('at').notNull(),
  },
  (t) => [index('effects_drain').on(t.runId, t.lane, t.state, t.id)],
);
