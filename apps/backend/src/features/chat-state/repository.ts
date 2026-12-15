// companion.db's chat_states: reads and writes, no rules (the manager is utils/manager.ts).
import { and, asc, eq, gte, inArray, or } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { chatStates, type ChatStateRow } from './schema.ts';

export interface ChatStates {
  readonly get: (thread: string) => Effect.Effect<ChatStateRow | undefined>;
  readonly ofOwner: (key: string) => Effect.Effect<ChatStateRow[]>;
  readonly ofThreads: (threads: readonly string[]) => Effect.Effect<ChatStateRow[]>;
  readonly put: (row: ChatStateRow) => Effect.Effect<void>;
  // the chats the reconcile pass looks at: those not looked at yet or active, and those put in a state since `since`;
  // the longest unchecked first
  readonly open: (since: number, limit: number) => Effect.Effect<ChatStateRow[]>;
}

export class ChatStateRepository extends Context.Service<ChatStateRepository, ChatStates>()(
  'agentlab/chat-state/ChatStateRepository',
  {
    make: Effect.gen(function* make() {
      const db = yield* Database;
      const service: ChatStates = {
        get: (thread) => Effect.sync(() => db.select().from(chatStates).where(eq(chatStates.threadId, thread)).get()),
        ofOwner: (key) => Effect.sync(() => db.select().from(chatStates).where(eq(chatStates.ownerKey, key)).all()),
        ofThreads: (threads) =>
          Effect.sync(() =>
            threads.length
              ? db
                  .select()
                  .from(chatStates)
                  .where(inArray(chatStates.threadId, [...threads]))
                  .all()
              : [],
          ),
        put: (row) =>
          Effect.sync(() => {
            db.insert(chatStates)
              .values(row)
              .onConflictDoUpdate({
                target: chatStates.threadId,
                set: {
                  ownerType: row.ownerType,
                  ownerKey: row.ownerKey,
                  state: row.state,
                  stateMs: row.stateMs,
                  sig: row.sig,
                  ownerLeft: row.ownerLeft,
                },
              })
              .run();
          }),
        open: (since, limit) =>
          Effect.sync(() =>
            db
              .select()
              .from(chatStates)
              .where(
                or(
                  inArray(chatStates.state, ['', 'active']),
                  and(eq(chatStates.state, 'settled'), gte(chatStates.stateMs, since)),
                ),
              )
              .orderBy(asc(chatStates.stateMs))
              .limit(limit)
              .all(),
          ),
      };
      return service;
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
