// Where each chat stands in the owner's list: settled or active, pinned, snoozed, gone, and when its newest run was asked
// for (what tells T3's own unsettle on a new message from the owner's).
import { and, desc, inArray, isNotNull, isNull, max, sql } from 'drizzle-orm';
import { Effect } from 'effect';
import { epochMs, field, query, type T3, type T3DbError } from './index.ts';
import { Run, Thread } from './schema.ts';

export interface ChatState {
  settled: boolean; // marked settled (settledOverride)
  pinned: boolean;
  snoozed: boolean;
  closed: boolean; // archived or deleted: never touched
  lastRunAt: number; // when its newest run was asked for (epoch ms), 0 with none
}

// A group of the owner's list: the chats that carry the same id are shown together under its name.
export interface ChatGroup {
  id: string;
  name: string;
}

// The group the newest of these chats is in; undefined when none is in one.
export function groupAmong(db: T3, threads: readonly string[]): Effect.Effect<ChatGroup | undefined, T3DbError> {
  return Effect.gen(function* among() {
    if (!threads.length) return undefined;
    const id = field(Thread.payload, 'group.id');
    const row = yield* query(() =>
      db
        .select({ id, name: field(Thread.payload, 'group.name') })
        .from(Thread)
        .where(and(inArray(Thread.threadId, [...threads]), isNotNull(id)))
        .orderBy(desc(Thread.updatedAt))
        .limit(1)
        .get(),
    );
    return row?.id && row.name ? { id: row.id, name: row.name } : undefined;
  });
}

// Whether each of these chats has T3's tag `tag`; a chat T3 has no row for, or that was deleted, is left out.
export function taggedAmong(
  db: T3,
  threads: readonly string[],
  tag: string,
): Effect.Effect<ReadonlyMap<string, boolean>, T3DbError> {
  if (!threads.length) return Effect.succeed(new Map());
  const has = sql<number>`exists (select 1 from json_each(${Thread.payload}, '$.tags') where value = ${tag})`;
  return Effect.map(
    query(() =>
      db
        .select({ id: Thread.threadId, has })
        .from(Thread)
        .where(and(inArray(Thread.threadId, [...threads]), isNull(Thread.deletedAt)))
        .all(),
    ),
    (rows) => new Map(rows.map((r) => [r.id, Boolean(r.has)])),
  );
}

// The state of each of these chats; a chat T3 has no row for is left out.
export function chatStates(db: T3, threads: readonly string[]): Effect.Effect<Record<string, ChatState>, T3DbError> {
  return Effect.gen(function* states() {
    const out: Record<string, ChatState> = {};
    if (!threads.length) return out;
    const rows = yield* query(() =>
      db
        .select({
          id: Thread.threadId,
          deleted: Thread.deletedAt,
          settled: field(Thread.payload, 'settledOverride'),
          pinned: field(Thread.payload, 'pinnedAt'),
          snoozed: field(Thread.payload, 'snoozedUntil'),
          archived: field(Thread.payload, 'archivedAt'),
        })
        .from(Thread)
        .where(inArray(Thread.threadId, [...threads]))
        .all(),
    );
    const runs = yield* query(() =>
      db
        .select({ thread: Run.threadId, at: max(Run.requestedAt) })
        .from(Run)
        .where(inArray(Run.threadId, [...threads]))
        .groupBy(Run.threadId)
        .all(),
    );
    const lastRun = new Map(runs.map((r) => [r.thread, r.at ? epochMs(r.at) : 0]));
    const now = Date.now();
    for (const r of rows) {
      out[r.id] = {
        settled: r.settled === 'settled',
        pinned: Boolean(r.pinned),
        snoozed: Boolean(r.snoozed) && epochMs(r.snoozed ?? '') > now,
        closed: Boolean(r.deleted || r.archived),
        lastRunAt: lastRun.get(r.id) ?? 0,
      };
    }
    return out;
  });
}
