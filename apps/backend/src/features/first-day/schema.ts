// The first day steps each person is through (hub.db): 'seen' marks their first look, 'all' that they never need it.
import { integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { FIRST_DAY_STEPS } from '@agentlab/core/hub-first-day';
import { rowOwners } from '@/features/people/index.ts';

export const firstDaySteps = sqliteTable(
  'first_day_steps',
  {
    email: text('email')
      .notNull()
      .references(() => rowOwners.email, { onDelete: 'cascade' }),
    step: text('step', { enum: [...FIRST_DAY_STEPS, 'seen', 'all'] }).notNull(),
    atMs: integer('at_ms').notNull(),
  },
  (t) => [primaryKey({ columns: [t.email, t.step] })],
);
