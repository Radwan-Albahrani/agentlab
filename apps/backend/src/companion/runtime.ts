// The companion's services, provided once over its companion.db: the one runtime its code (still mostly plain
// functions) runs their effects through. config.ts hands it the database at import; it is made on first use.
import type { Field } from '@agentlab/platform/companion';
import type { SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite';
import { Effect, Layer, ManagedRuntime, type Context } from 'effect';
import { SettingsRepository, SettingsService } from '../features/companions/companion/index.ts';
import { TasksRepository } from '../features/tasks/index.ts';
import { CompanionDb } from './utils/db.ts';

type Services = SettingsService | TasksRepository;

export interface RuntimeOptions {
  db: SQLiteBunDatabase; // companion.db, opened and migrated
  dir: string; // the companion's data folder
  schema: readonly Field[];
}

let options: RuntimeOptions | undefined;
let runtime: ManagedRuntime.ManagedRuntime<Services, never> | undefined;

export function provide(opts: RuntimeOptions): void {
  options = opts;
  runtime = undefined;
}

function appLayer(opts: RuntimeOptions): Layer.Layer<Services> {
  return Layer.mergeAll(
    SettingsService.layer({ dir: opts.dir, schema: opts.schema }).pipe(Layer.provide(SettingsRepository.layer)),
    TasksRepository.layer,
  ).pipe(Layer.provide(CompanionDb.layer(opts.db)));
}

// Runs `use` with the service `tag` now (every effect the companion's services make is synchronous).
export function useService<I extends Services, S, A, E>(
  tag: Context.Key<I, S>,
  use: (service: S) => Effect.Effect<A, E>,
): A {
  if (!options) throw new Error("the companion's services were used before config.ts provided companion.db");
  runtime ??= ManagedRuntime.make(appLayer(options));
  return runtime.runSync(Effect.flatMap(Effect.service(tag), use));
}
