// The host's side: the stacks and containers the hub shows. Each round the snapshot is saved (containers.json), and the
// network fixes a Compose or Coolify recreation made necessary become jobs.
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '@/entry/host/context.ts';
import { failing, type CheckFailed } from '@/utils/errors.ts';
import { joinNetworks } from './utils/inventory.ts';

export class StacksApplier extends Context.Service<
  StacksApplier,
  { readonly check: Effect.Effect<void, CheckFailed> }
>()('agentlab/stacks/StacksApplier') {
  static readonly layer: Layer.Layer<StacksApplier, never, HostContext> = Layer.effect(
    StacksApplier,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      return StacksApplier.of({
        check: Effect.tryPromise({ try: () => joinNetworks(host), catch: failing('containers') }).pipe(
          wide('host.stacks.check'),
        ),
      });
    }),
  );
}
