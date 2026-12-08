// runs.db's chats: every T3 chat agentlab started for someone other than the agent's own owner at work, one row each.
import { check, index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { oneOf } from '@agentlab/platform/db';
import { mentions } from '../../mentions/accounts/index.ts';

// What a chat is for: a run's plan, work, review or fix; a Docket @mention; a companion's chat over the bridge; a PR
// watch or one of its checks.
export const CHAT_PURPOSES = ['plan', 'work', 'review', 'fix', 'mention', 'bridge', 'watch', 'check'] as const;
export type ChatPurpose = (typeof CHAT_PURPOSES)[number];

export const chats = sqliteTable(
  'chats',
  {
    threadId: text('thread_id').primaryKey(),
    purpose: text('purpose', { enum: CHAT_PURPOSES }).notNull(),
    mentionId: text('mention_id').references(() => mentions.mentionId, { onDelete: 'set null' }),
    // the companion (its cluster name, its bot's container) that started it over the bridge: only it sends to, stops
    // or ends it; null for any other chat
    companionId: text('companion_id'),
    // the companion record (companions.json id) it speaks for, for good: its Docket tools and role; null: the agent's
    personaId: text('persona_id'),
    requestId: text('request_id').unique(), // the bridge start's own id (<companion>/<request>): a retry gets this chat
    createdMs: integer('created_ms').notNull(),
    archivedMs: integer('archived_ms'),
  },
  (t) => [
    index('chats_companion').on(t.companionId),
    index('chats_mention').on(t.mentionId),
    check('chats_purpose', oneOf('purpose', CHAT_PURPOSES)),
  ],
);

export type Chat = typeof chats.$inferSelect;
