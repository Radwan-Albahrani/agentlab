// The companion's services, provided once over its companion.db: the one runtime its code (still mostly plain
// functions) runs their effects through. config.ts hands it the database at import; it is made on first use.
import type { Field } from '@agentlab/platform/companion';
import { Effect, Layer, ManagedRuntime, type Context } from 'effect';
import { SettingsRepository, SettingsService } from '../features/companions/index.ts';
import { GithubSecrets, GithubService } from '../features/github/index.ts';
import { TasksRepository } from '../features/tasks/index.ts';
import { Database, type Db } from '../utils/database.ts';

type Services = GithubService | SettingsService | TasksRepository;

export interface RuntimeOptions {
  db: Db; // companion.db, opened and migrated
  dir: string; // the companion's data folder
  schema: readonly Field[];
  github: { appId: () => string; appKey: () => string }; // the GitHub App's two secrets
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
    GithubService.layer.pipe(Layer.provide(Layer.succeed(GithubSecrets, opts.github))),
  ).pipe(Layer.provide(Database.layer(opts.db)));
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
