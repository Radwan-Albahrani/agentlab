// The host's side: disk usage and the budget. The round's fill alerts (and the cleanup a full disk starts), the
// per-folder breakdown and the budget's measure, each run in a unit of its own by the watcher (usage.json).
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '@/entry/host/context.ts';
import { failing, type CheckFailed } from '@/utils/errors.ts';
import { check, measureBudget, scan, startScan, type StorageState } from './utils/storage.ts';

export class StorageApplier extends Context.Service<
  StorageApplier,
  {
    readonly check: (state: StorageState) => Effect.Effect<void, CheckFailed>;
    readonly scan: Effect.Effect<void, CheckFailed>;
    readonly budget: Effect.Effect<void, CheckFailed>;
    readonly rescan: Effect.Effect<void, CheckFailed>; // starts the breakdown's unit now
  }
>()('agentlab/storage/StorageApplier') {
  static readonly layer: Layer.Layer<StorageApplier, never, HostContext> = Layer.effect(
    StorageApplier,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      return StorageApplier.of({
        check: (state) =>
          Effect.tryPromise({ try: () => check(host, state), catch: failing('storage') }).pipe(
            wide('host.storage.check'),
          ),
        scan: Effect.tryPromise({ try: () => scan(host), catch: failing('scan') }).pipe(wide('host.storage.scan')),
        budget: Effect.try({
          try: () => {
            measureBudget(host);
          },
          catch: failing('budget'),
        }).pipe(wide('host.storage.budget')),
        rescan: Effect.tryPromise({ try: () => startScan(host), catch: failing('scan') }).pipe(
          wide('host.storage.rescan'),
        ),
      });
    }),
  );
}
