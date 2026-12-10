// The snoozes table: the Needs-you rows each person put off.
import { and, eq, gt, lte } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { HubBase } from '@/utils/base.ts';
import { RowOwnersRepository } from '@/features/people/index.ts';
import { snoozes } from './schema.ts';

export interface InboxStore {
  snoozed(email: string, after: number): Record<string, number>; // {row key: until ms} still put off after `after`
  put(email: string, key: string, untilMs: number): void;
  remove(email: string, key: string): void;
  clearPassed(after: number): void; // snoozes that ended by `after`
}

export class InboxRepository extends Context.Service<InboxRepository, InboxStore>()('hub/InboxRepository') {
  static readonly layer = Layer.effect(
    InboxRepository,
    Effect.gen(function* inbox() {
      const { db } = yield* HubBase;
      const owners = yield* RowOwnersRepository;
      return InboxRepository.of({
        snoozed: (email, after) =>
          Object.fromEntries(
            db
              .select()
              .from(snoozes)
              .where(and(eq(snoozes.email, email), gt(snoozes.untilMs, after)))
              .all()
              .map((r) => [r.rowKey, r.untilMs]),
          ),
        put: (email, key, untilMs) => {
          owners.ensure(email);
          db.insert(snoozes)
            .values({ email, rowKey: key, untilMs })
            .onConflictDoUpdate({ target: [snoozes.email, snoozes.rowKey], set: { untilMs } })
            .run();
        },
        remove: (email, key) => {
          db.delete(snoozes)
            .where(and(eq(snoozes.email, email), eq(snoozes.rowKey, key)))
            .run();
        },
        clearPassed: (after) => {
          db.delete(snoozes).where(lte(snoozes.untilMs, after)).run();
        },
      });
    }),
  );
}
