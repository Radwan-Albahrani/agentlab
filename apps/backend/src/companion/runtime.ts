// The companion's services, provided once over its companion.db: the one runtime its code (still mostly plain
// functions) runs their effects through. config.ts hands it the database at import; it is made on first use. A feature's
// service registers its layer here when its module loads (`serve`; config.ts does for the settings and the GitHub
// App's), so this file imports none of the features that use it.
import type { Field } from '@agentlab/platform/companion';
import { Effect, Layer, ManagedRuntime, type Context } from 'effect';
import { Database, type Db } from '../utils/database.ts';

export interface RuntimeOptions {
  db: Db; // companion.db, opened and migrated
  dir: string; // the companion's data folder
  files: string; // the companion's files folder (the agent's outbox folders are under it)
  schema: readonly Field[];
  github: { appId: () => string; appKey: () => string }; // the GitHub App's two secrets
}

type Make = (opts: RuntimeOptions) => Layer.Layer<never, never, Database>;

const makers: Make[] = [];

let options: RuntimeOptions | undefined;
let runtime: ManagedRuntime.ManagedRuntime<never, never> | undefined;

export function provide(opts: RuntimeOptions): void {
  options = opts;
  runtime = undefined;
}

// A service's layer, made from the companion's options when the runtime is.
export function serve(make: Make): void {
  makers.push(make);
  runtime = undefined;
}

function appLayer(opts: RuntimeOptions): Layer.Layer<never> {
  const all = makers.reduce<Layer.Layer<never, never, Database>>(
    (merged, make) => Layer.merge(merged, make(opts)),
    Layer.empty,
  );
  return all.pipe(Layer.provide(Database.layer(opts.db)));
}

// Runs `use` with the service `tag` now (every effect the companion's services make is synchronous).
export function useService<I, S, A, E>(tag: Context.Key<I, S>, use: (service: S) => Effect.Effect<A, E>): A {
  if (!options) throw new Error("the companion's services were used before config.ts provided companion.db");
  runtime ??= ManagedRuntime.make(appLayer(options));
  const run = Effect.flatMap(Effect.service(tag), use) as Effect.Effect<A, E>; // the layers made above provide the tag
  return runtime.runSync(run);
}
