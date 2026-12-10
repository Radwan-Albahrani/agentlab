// What the dependency job left in <data>/state/deps (held.json, rolled-back.json and status.json; utils/held.ts reads
// them), for the hub: the updates held back on the running release, and the job's last run. The job's own files
// (overlay, run.json, the base) are upgrade.ts's.
import type { DepsRun, HeldUpdate } from '@agentlab/core/host';
import { Context, Effect, Layer } from 'effect';
import { join } from 'node:path';
import { HostContext } from '@/entry/host/context.ts';
import { CURRENT_RELEASE } from '@/entry/host/settings.ts';
import { depsRun, heldUpdates } from './utils/held.ts';

export class DepsRepository extends Context.Service<
  DepsRepository,
  {
    // `retryAt`: when the dependency job next looks (null: not scheduled)
    readonly held: (retryAt: number | null) => Effect.Effect<HeldUpdate[]>;
    readonly lastRun: Effect.Effect<DepsRun | null>;
  }
>()('agentlab/deps/DepsRepository') {
  static readonly layer: Layer.Layer<DepsRepository, never, HostContext> = Layer.effect(
    DepsRepository,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      const dir = join(host.paths.state, 'deps');
      return DepsRepository.of({
        held: (retryAt) => Effect.sync(() => heldUpdates(dir, CURRENT_RELEASE, retryAt)),
        lastRun: Effect.sync(() => depsRun(dir)),
      });
    }),
  );
}
