// The stacks and containers the hub shows: each round the snapshot is saved, and the network fixes a Compose or
// Coolify recreation made necessary become jobs.
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '../../host/utils/context.ts';
import { failing, type CheckFailed } from '../../host/utils/errors.ts';
import { joinNetworks } from './utils/inventory.ts';

export class StacksService extends Context.Service<
  StacksService,
  { readonly check: Effect.Effect<void, CheckFailed> }
>()('agentlab/host/stacks/StacksService') {
  static readonly layer: Layer.Layer<StacksService, never, HostContext> = Layer.effect(
    StacksService,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      return StacksService.of({
        check: Effect.tryPromise({ try: () => joinNetworks(host), catch: failing('containers') }).pipe(
          wide('host.stacks.check'),
        ),
      });
    }),
  );
}
