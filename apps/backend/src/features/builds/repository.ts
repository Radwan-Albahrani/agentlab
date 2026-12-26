// docket.db's shared builds (`builds`, `build_claims`).
import { and, asc, desc, eq, gt, lte, ne, sql } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { buildClaims, builds } from './schema.ts';

export type BuildRow = typeof builds.$inferSelect;
export type ClaimRow = typeof buildClaims.$inferSelect;
export interface BuildRef {
  repo: string;
  key: string;
}

export class BuildsRepository extends Context.Service<
  BuildsRepository,
  {
    readonly own: (owner: string, ref: BuildRef) => Effect.Effect<BuildRow | undefined>;
    // another person's, the one used last
    readonly others: (owner: string, ref: BuildRef) => Effect.Effect<BuildRow | undefined>;
    readonly list: (owner: string) => Effect.Effect<BuildRow[]>;
    // false: this person has one already, and nothing changed
    readonly add: (row: BuildRow) => Effect.Effect<boolean>;
    readonly touch: (row: BuildRow, usedMs: number) => Effect.Effect<void>;
    readonly remove: (row: BuildRow) => Effect.Effect<void>;
    // every build, the least recently used first
    readonly all: () => Effect.Effect<BuildRow[]>;
    readonly total: () => Effect.Effect<number>;
    // the unexpired claim of one person, or (others) of anybody else, the oldest
    readonly claim: (owner: string, ref: BuildRef, after: number) => Effect.Effect<ClaimRow | undefined>;
    readonly otherClaim: (owner: string, ref: BuildRef, after: number) => Effect.Effect<ClaimRow | undefined>;
    readonly setClaim: (row: ClaimRow) => Effect.Effect<void>;
    // true: there was one; with `agent`, only that agent's
    readonly dropClaim: (owner: string, ref: BuildRef, agent?: string) => Effect.Effect<boolean>;
    readonly expire: (before: number) => Effect.Effect<void>;
  }
>()('agentlab/builds/BuildsRepository', {
  make: Effect.gen(function* make() {
    const db = yield* Database;
    const at = (owner: string, ref: BuildRef) =>
      and(eq(builds.owner, owner), eq(builds.repo, ref.repo), eq(builds.key, ref.key));
    const claimAt = (ref: BuildRef) => and(eq(buildClaims.repo, ref.repo), eq(buildClaims.key, ref.key));
    return {
      own: (owner, ref) => Effect.sync(() => db.select().from(builds).where(at(owner, ref)).get()),
      others: (owner, ref) =>
        Effect.sync(() =>
          db
            .select()
            .from(builds)
            .where(and(eq(builds.repo, ref.repo), eq(builds.key, ref.key), ne(builds.owner, owner)))
            .orderBy(desc(builds.usedMs))
            .limit(1)
            .get(),
        ),
      list: (owner) =>
        Effect.sync(() => db.select().from(builds).where(eq(builds.owner, owner)).orderBy(desc(builds.usedMs)).all()),
      add: (row) => Effect.sync(() => db.insert(builds).values(row).onConflictDoNothing().returning().all().length > 0),
      touch: (row, usedMs) =>
        Effect.sync(() => {
          db.update(builds).set({ usedMs }).where(at(row.owner, row)).run();
        }),
      remove: (row) =>
        Effect.sync(() => {
          db.delete(builds).where(at(row.owner, row)).run();
        }),
      all: () => Effect.sync(() => db.select().from(builds).orderBy(asc(builds.usedMs)).all()),
      total: () =>
        Effect.sync(
          () =>
            db
              .select({ n: sql`coalesce(sum(${builds.size}), 0)`.mapWith(Number) })
              .from(builds)
              .get()?.n ?? 0,
        ),
      claim: (owner, ref, after) =>
        Effect.sync(() =>
          db
            .select()
            .from(buildClaims)
            .where(and(eq(buildClaims.owner, owner), claimAt(ref), gt(buildClaims.sinceMs, after)))
            .get(),
        ),
      otherClaim: (owner, ref, after) =>
        Effect.sync(() =>
          db
            .select()
            .from(buildClaims)
            .where(and(ne(buildClaims.owner, owner), claimAt(ref), gt(buildClaims.sinceMs, after)))
            .orderBy(asc(buildClaims.sinceMs))
            .limit(1)
            .get(),
        ),
      setClaim: (row) =>
        Effect.sync(() => {
          db.insert(buildClaims)
            .values(row)
            .onConflictDoUpdate({
              target: [buildClaims.owner, buildClaims.repo, buildClaims.key],
              set: { agent: row.agent, holder: row.holder, sinceMs: row.sinceMs },
            })
            .run();
        }),
      dropClaim: (owner, ref, agent) =>
        Effect.sync(
          () =>
            db
              .delete(buildClaims)
              .where(
                and(
                  eq(buildClaims.owner, owner),
                  claimAt(ref),
                  agent === undefined ? undefined : eq(buildClaims.agent, agent),
                ),
              )
              .returning()
              .all().length > 0,
        ),
      expire: (before) =>
        Effect.sync(() => {
          db.delete(buildClaims).where(lte(buildClaims.sinceMs, before)).run();
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
