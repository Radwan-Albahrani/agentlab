// The cleanup's history, cleanup.json in the watcher's folder (utils/log.ts reads and writes it): what the hub's
// Cleanup page shows.
import type { CleanupLog } from '@agentlab/core/host';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '@/entry/host/context.ts';
import { cleanupLog } from './utils/log.ts';

export class CleanupRepository extends Context.Service<
  CleanupRepository,
  { readonly log: Effect.Effect<CleanupLog> }
>()('agentlab/cleanup/CleanupRepository') {
  static readonly layer: Layer.Layer<CleanupRepository, never, HostContext> = Layer.effect(
    CleanupRepository,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      return CleanupRepository.of({ log: Effect.sync(() => cleanupLog(host.store)) });
    }),
  );
}
