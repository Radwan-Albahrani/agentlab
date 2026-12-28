// Shared builds in docket.db: each stored build of one person, and who is building one that is missing.
import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const builds = sqliteTable(
  'builds',
  {
    owner: text('owner').notNull(), // the person's email
    repo: text('repo').notNull(),
    key: text('key').notNull(),
    file: text('file').notNull(), // its name in the builds folder
    name: text('name').notNull(),
    size: integer('size').notNull(),
    sha256: text('sha256').notNull(),
    agent: text('agent').notNull(), // who handed it in
    note: text('note').notNull(),
    madeMs: integer('made_ms').notNull(),
    usedMs: integer('used_ms').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.owner, t.repo, t.key] }),
    index('builds_repo_key').on(t.repo, t.key),
    index('builds_used').on(t.usedMs),
  ],
);

export const buildClaims = sqliteTable(
  'build_claims',
  {
    owner: text('owner').notNull(),
    repo: text('repo').notNull(),
    key: text('key').notNull(),
    agent: text('agent').notNull(),
    holder: text('holder').notNull(), // the chat that claimed it, '' none
    sinceMs: integer('since_ms').notNull(),
  },
  (t) => [primaryKey({ columns: [t.owner, t.repo, t.key] }), index('build_claims_repo_key').on(t.repo, t.key)],
);
