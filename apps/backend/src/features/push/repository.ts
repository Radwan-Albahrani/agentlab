// hub.db's push tables: web push subscriptions, Bark devices and their alert switches, the log of what went to a phone,
// and what the senders have already sent.
import { and, asc, desc, eq, inArray, max } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { HubBase } from '@/utils/base.ts';
import type { Db } from '@/utils/database.ts';
import { RowOwnersRepository, type RowOwnersStore } from '@/features/people/index.ts';
import { barkAlerts, barkDevices, notifyLog, pushSubscriptions, sent } from './schema.ts';

export type SubscriptionRow = typeof pushSubscriptions.$inferSelect;
export type BarkRow = typeof barkDevices.$inferSelect;
export type LogRow = typeof notifyLog.$inferSelect;
export type NewLogRow = typeof notifyLog.$inferInsert;
export type AlertSwitch = typeof barkAlerts.$inferSelect;

export interface PushStore {
  people(): string[]; // everyone with a web push subscription
  subscriptions(email: string): SubscriptionRow[]; // oldest first
  addSubscription(row: SubscriptionRow, keep: number): void; // the person's newest `keep` stay
  removeSubscription(email: string, endpoint: string): boolean;
  bark(email: string): { device: BarkRow; alerts: AlertSwitch[] } | undefined;
  saveBark(device: BarkRow, alerts: readonly AlertSwitch[]): void;
  log(email: string, limit: number): LogRow[]; // newest first
  addLog(row: NewLogRow, keep: number): void; // the person's newest `keep` stay
}

export function pushStore(db: Db, owners: RowOwnersStore): PushStore {
  return {
    people: () =>
      db
        .selectDistinct({ email: pushSubscriptions.email })
        .from(pushSubscriptions)
        .orderBy(asc(pushSubscriptions.email))
        .all()
        .map((r) => r.email),
    subscriptions: (email) =>
      db
        .select()
        .from(pushSubscriptions)
        .where(eq(pushSubscriptions.email, email))
        .orderBy(asc(pushSubscriptions.createdMs))
        .all(),
    addSubscription: (row, keep) => {
      owners.ensure(row.email);
      db.transaction((tx) => {
        tx.insert(pushSubscriptions)
          .values(row)
          .onConflictDoUpdate({ target: pushSubscriptions.endpoint, set: row })
          .run();
        const stale = tx
          .select({ endpoint: pushSubscriptions.endpoint })
          .from(pushSubscriptions)
          .where(eq(pushSubscriptions.email, row.email))
          .orderBy(desc(pushSubscriptions.createdMs))
          .offset(keep)
          .limit(-1)
          .all()
          .map((r) => r.endpoint);
        if (stale.length) tx.delete(pushSubscriptions).where(inArray(pushSubscriptions.endpoint, stale)).run();
      });
    },
    removeSubscription: (email, endpoint) =>
      db
        .delete(pushSubscriptions)
        .where(and(eq(pushSubscriptions.email, email), eq(pushSubscriptions.endpoint, endpoint)))
        .returning({ endpoint: pushSubscriptions.endpoint })
        .all().length > 0,
    bark: (email) => {
      const device = db.select().from(barkDevices).where(eq(barkDevices.email, email)).get();
      if (!device) return undefined;
      return { device, alerts: db.select().from(barkAlerts).where(eq(barkAlerts.email, email)).all() };
    },
    saveBark: (device, alerts) => {
      owners.ensure(device.email);
      db.transaction((tx) => {
        tx.insert(barkDevices).values(device).onConflictDoUpdate({ target: barkDevices.email, set: device }).run();
        tx.delete(barkAlerts).where(eq(barkAlerts.email, device.email)).run();
        if (alerts.length)
          tx.insert(barkAlerts)
            .values([...alerts])
            .run();
      });
    },
    log: (email, limit) =>
      db
        .select()
        .from(notifyLog)
        .where(eq(notifyLog.email, email))
        .orderBy(desc(notifyLog.atMs), desc(notifyLog.id))
        .limit(limit)
        .all(),
    addLog: (row, keep) => {
      owners.ensure(row.email);
      db.transaction((tx) => {
        tx.insert(notifyLog).values(row).run();
        const stale = tx
          .select({ id: notifyLog.id })
          .from(notifyLog)
          .where(eq(notifyLog.email, row.email))
          .orderBy(desc(notifyLog.atMs), desc(notifyLog.id))
          .offset(keep)
          .limit(-1)
          .all()
          .map((r) => r.id);
        if (stale.length) tx.delete(notifyLog).where(inArray(notifyLog.id, stale)).run();
      });
    },
  };
}

export class PushRepository extends Context.Service<PushRepository, PushStore>()('hub/PushRepository') {
  static readonly layer = Layer.effect(
    PushRepository,
    Effect.gen(function* push() {
      const { db } = yield* HubBase;
      return pushStore(db, yield* RowOwnersRepository);
    }),
  );
}

// What the senders have sent or seen (the `sent` table).
export interface SentStore {
  at(kind: string, key: string): number | undefined;
  keys(kind: string): string[]; // oldest first
  newest(kind: string): number | undefined;
  put(kind: string, key: string, atMs: number): void;
  replace(kind: string, keys: readonly string[], atMs: number): void; // the keys of `kind` become these
  drop(kind: string, key: string): void;
  prune(kind: string, keep: number): void; // the newest `keep` stay
}

const of = (kind: string, key: string) => and(eq(sent.kind, kind), eq(sent.key, key));

// A kind's keys, oldest first, read through the database or the transaction it is in.
const keysOf = (from: Pick<Db, 'select'>, kind: string) =>
  from
    .select({ key: sent.key })
    .from(sent)
    .where(eq(sent.kind, kind))
    .orderBy(asc(sent.atMs), asc(sent.key))
    .all()
    .map((r) => r.key);

export function sentStore(db: Db): SentStore {
  return {
    at: (kind, key) => db.select().from(sent).where(of(kind, key)).get()?.atMs,
    keys: (kind) => keysOf(db, kind),
    newest: (kind) =>
      db
        .select({ at: max(sent.atMs) })
        .from(sent)
        .where(eq(sent.kind, kind))
        .get()?.at ?? undefined,
    put: (kind, key, atMs) => {
      db.insert(sent)
        .values({ kind, key, atMs })
        .onConflictDoUpdate({ target: [sent.kind, sent.key], set: { atMs } })
        .run();
    },
    replace: (kind, keys, atMs) => {
      db.transaction((tx) => {
        const had = new Set(keysOf(tx, kind));
        const now = new Set(keys);
        for (const key of had) if (!now.has(key)) tx.delete(sent).where(of(kind, key)).run();
        for (const key of now) if (!had.has(key)) tx.insert(sent).values({ kind, key, atMs }).run();
      });
    },
    drop: (kind, key) => {
      db.delete(sent).where(of(kind, key)).run();
    },
    prune: (kind, keep) => {
      const stale = db
        .select({ key: sent.key })
        .from(sent)
        .where(eq(sent.kind, kind))
        .orderBy(desc(sent.atMs), desc(sent.key))
        .offset(keep)
        .limit(-1)
        .all()
        .map((r) => r.key);
      if (stale.length)
        db.delete(sent)
          .where(and(eq(sent.kind, kind), inArray(sent.key, stale)))
          .run();
    },
  };
}

export class SentRepository extends Context.Service<SentRepository, SentStore>()('hub/SentRepository') {
  static readonly layer = Layer.effect(
    SentRepository,
    Effect.map(HubBase, ({ db }) => sentStore(db)),
  );
}
