// The dependency upgrade (the host's daily `deps-upgrade` job): versions past their grace period tried together in a
// sandbox, accepted into the next release when the checks pass, held back with why when they do not.
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '../../host/utils/context.ts';
import { failing, type CheckFailed } from '../../host/utils/errors.ts';
import { depsUpgrade, type Advanced, type DepsEnv } from './utils/upgrade.ts';

export class DepsService extends Context.Service<
  DepsService,
  { readonly upgrade: (env: DepsEnv) => Effect.Effect<Advanced, CheckFailed> }
>()('agentlab/host/deps/DepsService') {
  static readonly layer: Layer.Layer<DepsService, never, HostContext> = Layer.effect(
    DepsService,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      return DepsService.of({
        upgrade: (env) =>
          Effect.tryPromise({ try: () => depsUpgrade(host, env), catch: failing('deps upgrade') }).pipe(
            wide('host.deps.upgrade'),
          ),
      });
    }),
  );
}
