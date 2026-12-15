// The chat-state feature's table in companion.db: one row for each T3 chat the companion opened or drives, with the record
// that owns it. The migration (0016) makes the table, which this describes.
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

// What owns a chat: a task row (a task, case, errand, vacation reply, team look, digest or hub ask), a review (its task's
// key) or a product-update draft (its folder).
export const OWNER_TYPES = ['task', 'review', 'draft'] as const;
export type OwnerType = (typeof OWNER_TYPES)[number];

// The state the manager last found the chat in or put it in: '' before it looked, closed (archived or deleted) and
// refused (the agent does not let this companion settle it) are never looked at again.
export const KEPT_STATES = ['', 'active', 'settled', 'closed', 'refused'] as const;
export type Kept = (typeof KEPT_STATES)[number];

export const chatStates = sqliteTable(
  'chat_states',
  {
    threadId: text('thread_id').primaryKey(),
    ownerType: text('owner_type').$type<OwnerType>().notNull(),
    ownerKey: text('owner_key').notNull(),
    state: text('state').$type<Kept>().notNull().default(''),
    stateMs: integer('state_ms').notNull().default(0), // when that was
    sig: text('sig').notNull().default(''), // what its record stood at then (the rule's signature)
    ownerLeft: integer('owner_left', { mode: 'boolean' }).notNull().default(false), // the owner changed it by hand since
    createdMs: integer('created_ms').notNull(),
  },
  (t) => [index('chat_states_owner').on(t.ownerKey), index('chat_states_state').on(t.state)],
);

export type ChatStateRow = typeof chatStates.$inferSelect;
