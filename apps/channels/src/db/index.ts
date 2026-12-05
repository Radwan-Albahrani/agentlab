// channels.db: a person's channels as the service knows them (each with its machine's snapshot), which companion owns
// each thread, the WhatsApp contact windows of the safety floor, and the rows the transports keep. Drizzle on
// bun:sqlite, its migrations run at start.
import { Database } from 'bun:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { and, eq, gte } from 'drizzle-orm';
import { drizzle, type SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import type { MigrationsJournal } from 'drizzle-orm/migrator';
import { primaryKey, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { Policy } from '@agentlab/contracts/channels';

export const channels = sqliteTable('channels', {
  id: text('id').primaryKey(),
  config: text('config', { mode: 'json' }).notNull(), // the Channel record (contracts/channels), as last applied
  snapshot: text('snapshot', { mode: 'json' }), // its lifecycle machine's persisted snapshot
  updated: real('updated').notNull(),
});

// The companion that started or answered a thread (or posted a message): later messages and button presses there go to it.
export const threads = sqliteTable(
  'threads',
  {
    channel: text('channel').notNull(),
    conversation: text('conversation').notNull(),
    thread: text('thread').notNull(), // a thread's root ts, or a message's own ts
    companion: text('companion').notNull(),
    at: real('at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.channel, t.conversation, t.thread] })],
);

// When someone last wrote to the channel in a conversation (the floor: WhatsApp writes only where it was contacted).
export const contacts = sqliteTable(
  'contacts',
  {
    channel: text('channel').notNull(),
    conversation: text('conversation').notNull(),
    at: real('at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.channel, t.conversation] })],
);

// The transports' own rows (each under its adapter's storeKeys prefix), per channel.
export const store = sqliteTable(
  'store',
  {
    channel: text('channel').notNull(),
    key: text('key').notNull(),
    value: text('value', { mode: 'json' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.channel, t.key] })],
);

// The owner's id on the app as the transport learnt it (WhatsApp: whoever linked the device), per channel.
export const owners = sqliteTable('owners', {
  channel: text('channel').primaryKey(),
  owner: text('owner').notNull(),
});

// What each attached companion decided about the channel (contracts/channels Policy): pushed by the companion whenever
// its settings change; access the owner gives in the chat (WhatsApp's /allow) lands here at once, and in the
// companion's own settings through a `grant` event.
export const policies = sqliteTable(
  'policies',
  {
    channel: text('channel').notNull(),
    companion: text('companion').notNull(),
    policy: text('policy', { mode: 'json' }).notNull(),
    at: real('at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.channel, t.companion] })],
);

// A WhatsApp channel's QR code or pairing code while the person links it (the hub shows it).
export const links = sqliteTable('links', {
  channel: text('channel').primaryKey(),
  link: text('link', { mode: 'json' }).notNull(),
  at: real('at').notNull(),
});

const BASELINE = `
CREATE TABLE IF NOT EXISTS channels (id TEXT PRIMARY KEY, config JSON NOT NULL, snapshot JSON, updated FLOAT NOT NULL);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS threads (channel TEXT NOT NULL, conversation TEXT NOT NULL, thread TEXT NOT NULL,
  companion TEXT NOT NULL, at FLOAT NOT NULL, PRIMARY KEY (channel, conversation, thread));
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS contacts (channel TEXT NOT NULL, conversation TEXT NOT NULL, at FLOAT NOT NULL,
  PRIMARY KEY (channel, conversation));
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS store (channel TEXT NOT NULL, key TEXT NOT NULL, value JSON NOT NULL,
  PRIMARY KEY (channel, key));
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS owners (channel TEXT PRIMARY KEY, owner TEXT NOT NULL);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS policies (channel TEXT NOT NULL, companion TEXT NOT NULL, policy JSON NOT NULL,
  at FLOAT NOT NULL, PRIMARY KEY (channel, companion));
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS links (channel TEXT PRIMARY KEY, link JSON NOT NULL, at FLOAT NOT NULL);
`;

const MIGRATIONS: MigrationsJournal = [{ name: '0000_baseline', timestamp: Date.UTC(2026, 11, 5), sql: BASELINE }];

export type Db = SQLiteBunDatabase & { $client: Database };

// channels.db at `path` ('' : in memory, for tests), migrated, readable by its owner only.
export function openDb(path: string): Db {
  if (path) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const client = new Database(path || ':memory:', { create: true });
  if (path) chmodSync(path, 0o600);
  client.run('pragma journal_mode = wal');
  client.run('pragma busy_timeout = 5000');
  const db = drizzle({ client });
  migrate(db, MIGRATIONS);
  return db;
}

export function now(): number {
  return Date.now() / 1000;
}

// A channel's transport rows carried over from the companion that ran its app before (agentctl's cutover writes
// <data>/carry/<channel>.json): the channel starts afresh from them, since the companion ran the app last. What a
// cutover that was rolled back left (its lifecycle with its retries, store, owner, link, threads, contacts) is older;
// the companions' policies stay, as they push them again whenever they change.
export function carryIn(db: Db, channel: string, rows: Record<string, unknown>): void {
  db.transaction((tx) => {
    tx.update(channels).set({ snapshot: null }).where(eq(channels.id, channel)).run();
    tx.delete(owners).where(eq(owners.channel, channel)).run();
    tx.delete(links).where(eq(links.channel, channel)).run();
    tx.delete(threads).where(eq(threads.channel, channel)).run();
    tx.delete(contacts).where(eq(contacts.channel, channel)).run();
    tx.delete(store).where(eq(store.channel, channel)).run();
    for (const [key, value] of Object.entries(rows)) tx.insert(store).values({ channel, key, value }).run();
  });
}

export function threadOwner(db: Db, channel: string, conversation: string, thread: string): string | null {
  const row = db
    .select({ companion: threads.companion })
    .from(threads)
    .where(and(eq(threads.channel, channel), eq(threads.conversation, conversation), eq(threads.thread, thread)))
    .get();
  return row?.companion ?? null;
}

export function ownThread(db: Db, channel: string, conversation: string, thread: string, companion: string): void {
  db.insert(threads)
    .values({ channel, conversation, thread, companion, at: now() })
    .onConflictDoUpdate({
      target: [threads.channel, threads.conversation, threads.thread],
      set: { companion, at: now() },
    })
    .run();
}

export function contacted(db: Db, channel: string, conversation: string, at = now()): void {
  db.insert(contacts)
    .values({ channel, conversation, at })
    .onConflictDoUpdate({ target: [contacts.channel, contacts.conversation], set: { at } })
    .run();
}

// Did someone write to the channel in this conversation since `since` (epoch seconds)?
export function contactedSince(db: Db, channel: string, conversation: string, since: number): boolean {
  return Boolean(
    db
      .select({ at: contacts.at })
      .from(contacts)
      .where(and(eq(contacts.channel, channel), eq(contacts.conversation, conversation), gte(contacts.at, since)))
      .get(),
  );
}

// A companion's pushed policy for a channel, or null when it never pushed one.
export function policyOf(db: Db, channel: string, companion: string): Policy | null {
  const row = db
    .select({ policy: policies.policy })
    .from(policies)
    .where(and(eq(policies.channel, channel), eq(policies.companion, companion)))
    .get();
  const parsed = Policy.safeParse(row?.policy);
  return parsed.success ? parsed.data : null;
}

export function setPolicy(db: Db, channel: string, companion: string, policy: Policy): void {
  db.insert(policies)
    .values({ channel, companion, policy, at: now() })
    .onConflictDoUpdate({ target: [policies.channel, policies.companion], set: { policy, at: now() } })
    .run();
}
