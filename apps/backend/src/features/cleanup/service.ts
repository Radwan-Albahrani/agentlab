// The cleanup, the host queue's `janitor` job (and `janitor-preview`, the same with `dry`, which only lists): every
// agent tidied, agentlab's leftovers on the host, every disk trimmed, the run kept in cleanup.json for the hub.
import type { CleanupItem, CleanupLog } from '@agentlab/core/host';
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '@/entry/host/context.ts';
import { failing, type CheckFailed } from '@/utils/errors.ts';
import { CleanupRepository } from './repository.ts';
import { janitor, type Step } from './utils/janitor.ts';

export interface CleanupDone {
  report: string[];
  freed: number;
  items: CleanupItem[];
}

export class CleanupService extends Context.Service<
  CleanupService,
  {
    readonly run: (dry: boolean, why?: string, step?: Step) => Effect.Effect<CleanupDone, CheckFailed>;
    readonly log: Effect.Effect<CleanupLog>;
  }
>()('agentlab/cleanup/CleanupService') {
  static readonly layer: Layer.Layer<CleanupService, never, HostContext> = Layer.effect(
    CleanupService,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      const repository = yield* CleanupRepository;
      return CleanupService.of({
        run: (dry, why, step) =>
          Effect.tryPromise({
            try: () => janitor(host, dry, undefined, why, step),
            catch: failing('cleanup'),
          }).pipe(wide('host.cleanup.run', { cleanup: { dry, why } })),
        log: repository.log,
      });
    }),
  ).pipe(Layer.provide(CleanupRepository.layer));
}
