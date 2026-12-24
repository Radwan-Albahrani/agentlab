// The first_day_steps table: reads and writes only.
import { eq } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { PeopleOwnersRepository } from '@/features/people/index.ts';
import { firstDaySteps } from './schema.ts';

export type Mark = typeof firstDaySteps.$inferSelect.step;

export class FirstDayRepository extends Context.Service<
  FirstDayRepository,
  {
    readonly marks: (email: string) => Effect.Effect<ReadonlySet<Mark>>;
    readonly mark: (email: string, step: Mark, atMs: number) => Effect.Effect<void>;
  }
>()('agentlab/first-day/FirstDayRepository', {
  make: Effect.gen(function* make() {
    const db = yield* Database;
    const owners = yield* PeopleOwnersRepository;
    return {
      marks: (email: string) =>
        Effect.sync(
          (): ReadonlySet<Mark> =>
            new Set(
              db
                .select()
                .from(firstDaySteps)
                .where(eq(firstDaySteps.email, email))
                .all()
                .map((r) => r.step),
            ),
        ),
      mark: (email: string, step: Mark, atMs: number) =>
        Effect.gen(function* mark() {
          yield* owners.ensure(email);
          yield* Effect.sync(() => {
            db.insert(firstDaySteps).values({ email, step, atMs }).onConflictDoNothing().run();
          });
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(PeopleOwnersRepository.layer));
}
