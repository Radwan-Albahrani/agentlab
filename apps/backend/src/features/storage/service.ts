// Disk usage and the budget: the round's fill alerts (and the cleanup a full disk starts), the per-folder breakdown and
// the budget's measure, each run in a unit of its own by the watcher.
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '../../host/utils/context.ts';
import { failing, type CheckFailed } from '../../host/utils/errors.ts';
import { check, measureBudget, scan, startScan, type StorageState } from './utils/storage.ts';

export class StorageService extends Context.Service<
  StorageService,
  {
    readonly check: (state: StorageState) => Effect.Effect<void, CheckFailed>;
    readonly scan: Effect.Effect<void, CheckFailed>;
    readonly budget: Effect.Effect<void, CheckFailed>;
    readonly rescan: Effect.Effect<void, CheckFailed>; // starts the breakdown's unit now
  }
>()('agentlab/host/storage/StorageService') {
  static readonly layer: Layer.Layer<StorageService, never, HostContext> = Layer.effect(
    StorageService,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      return StorageService.of({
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
