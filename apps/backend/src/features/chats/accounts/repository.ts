// runs.db's chats rows: reads and writes only.
import { eq } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { RunsDatabase } from '../../../accounts/utils/db.ts';
import { chats, type Chat } from './schema.ts';

export type NewChat = typeof chats.$inferInsert;

export class ChatsRepository extends Context.Service<
  ChatsRepository,
  {
    readonly get: (threadId: string) => Effect.Effect<Chat | undefined>;
    readonly byRequest: (requestId: string) => Effect.Effect<Chat | undefined>;
    // a new chat's row; one already there stays as it is
    readonly add: (chat: NewChat) => Effect.Effect<void>;
    // the chat's row, its purpose, mention and record set to these whether it had a row or not
    readonly put: (chat: NewChat) => Effect.Effect<void>;
    readonly setCompanion: (threadId: string, companionId: string) => Effect.Effect<void>;
    readonly forgetRequest: (requestId: string) => Effect.Effect<void>;
    readonly archive: (threadId: string, atMs: number) => Effect.Effect<void>;
  }
>()('agentlab/chats/ChatsRepository', {
  make: Effect.gen(function* make() {
    const db = yield* RunsDatabase;
    return {
      get: (threadId) => Effect.sync(() => db.select().from(chats).where(eq(chats.threadId, threadId)).get()),
      byRequest: (requestId) => Effect.sync(() => db.select().from(chats).where(eq(chats.requestId, requestId)).get()),
      add: (chat) => Effect.sync(() => db.insert(chats).values(chat).onConflictDoNothing().run()),
      put: (chat) =>
        Effect.sync(() =>
          db
            .insert(chats)
            .values(chat)
            .onConflictDoUpdate({
              target: chats.threadId,
              set: { purpose: chat.purpose, mentionId: chat.mentionId ?? null, personaId: chat.personaId ?? null },
            })
            .run(),
        ),
      setCompanion: (threadId, companionId) =>
        Effect.sync(() => db.update(chats).set({ companionId }).where(eq(chats.threadId, threadId)).run()),
      forgetRequest: (requestId) =>
        Effect.sync(() => db.update(chats).set({ requestId: null }).where(eq(chats.requestId, requestId)).run()),
      archive: (threadId, atMs) =>
        Effect.sync(() => db.update(chats).set({ archivedMs: atMs }).where(eq(chats.threadId, threadId)).run()),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
