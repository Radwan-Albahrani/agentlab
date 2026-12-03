// T3's database read-only, with what its rows mean (which run is open, which chat is a worker) and T3's time format.
// The one reader: the agent, the companion and the hub import it instead of keeping copies.
import { Database } from 'bun:sqlite';
import { and, desc, eq, inArray, isNull, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { drizzle, type SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite';
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import { Message, Request, Run, Thread } from './schema.ts';

export * from './schema.ts';

// A run in one of these is over; any other status with no end time is in progress.
export const SETTLED = ['completed', 'cancelled', 'failed', 'interrupted', 'rolled_back'];
// A run in one of these is under way or about to be: named, so a status T3 adds later is not counted.
export const ACTIVE = ['queued', 'preparing', 'starting', 'running', 'waiting'];

export type T3 = SQLiteBunDatabase;

export function field(payload: AnySQLiteColumn, path: string): SQL<string | null> {
  return sql<string | null>`json_extract(${payload}, ${`$.${path}`})`;
}

// payload.text (NULL when the payload has none).
export function textOf(payload: AnySQLiteColumn): SQL<string | null> {
  return field(payload, 'text');
}

// A request the agent ends its turn with, answered by a plain message: T3 doesn't wait on it.
export function answeredByMessage(): SQL<boolean> {
  return sql<boolean>`coalesce(${field(Request.payload, 'responseCapability.type')} = 'message', 0)`;
}

// The lead chat of a worker chat (newer T3: lineage.parentThreadId; older: parentThreadId); pass an alias's payload.
export function parentOf(payload: AnySQLiteColumn): SQL<string | null> {
  return sql<string | null>`coalesce(${field(payload, 'lineage.parentThreadId')}, ${field(payload, 'parentThreadId')})`;
}

// A run with no end time yet, whatever its status says.
export function isOpen(): SQL {
  return isNull(Run.completedAt);
}

// A run that has neither an end time nor a finished status.
export function inProgress(): SQL {
  return and(isOpen(), notInArray(Run.status, SETTLED)) ?? sql`0`;
}

// A run with no end time and one of the ACTIVE statuses.
export function isActive(): SQL {
  return and(isOpen(), inArray(Run.status, ACTIVE)) ?? sql`0`;
}

// A chat started through T3's API (subagents, orchestrator workers, companion tasks), not by the owner.
export function isWorker(): SQL {
  return inArray(field(Thread.payload, 'creationSource'), ['mcp', 'provider']);
}

// A subagent's chat: part of its lead's, never a chat of its own.
export function isSubagent(): SQL {
  return sql`coalesce(${field(Thread.payload, 'lineage.relationshipToParent')}, '') = 'subagent'`;
}

// A message the owner typed in T3 itself (its app or web page).
export function typedInT3(): SQL {
  return sql`coalesce(${field(Message.payload, 'createdBy')}, '') = 'user'`;
}

// A message someone asked the agent: typed in T3, or sent through T3's API (the companion's); not T3's own notes.
export function isAsk(): SQL {
  return or(typedInT3(), sql`${field(Message.payload, 'creationSource')} = 'mcp'`) ?? sql`0`;
}

// A T3 time (ISO 8601 in UTC, ending in Z) in epoch seconds; 0 when there is none.
export function epoch(iso: unknown): number {
  if (typeof iso !== 'string' || !iso) return 0;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new RangeError(`not a T3 time: ${iso}`);
  return ms / 1000;
}

// Epoch seconds (default now) as T3 writes times, e.g. 2026-11-04T11:48:15.816Z; compared as strings with T3's.
export function stamp(at?: number): string {
  return new Date(at === undefined ? Date.now() : at * 1000).toISOString();
}

// statev2.sqlite read-only (T3 writes it all the time): open for one use, closed after.
export function openT3(path: string, timeoutMs = 5000): { db: T3; close: () => void } {
  const client = new Database(path, { readonly: true });
  client.run(`pragma busy_timeout = ${timeoutMs}`);
  return {
    db: drizzle({ client }),
    close: () => {
      client.close();
    },
  };
}

// The owner's most recently active chat (one they started, not deleted), or ''.
export function newestOwnerChat(db: T3): string {
  const row = db
    .select({ id: Thread.threadId })
    .from(Thread)
    .where(and(isNull(Thread.deletedAt), eq(field(Thread.payload, 'createdBy'), 'user')))
    .orderBy(desc(Thread.updatedAt))
    .limit(1)
    .get();
  return row?.id ?? '';
}

export function readT3<T>(path: string, read: (db: T3) => T): T {
  const { db, close } = openT3(path);
  try {
    return read(db);
  } finally {
    close();
  }
}
