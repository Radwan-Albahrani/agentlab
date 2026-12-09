// The host's side: changed secret files applied where they are used, by secrets-map.json's rules (and the extra
// secrets' narrow ones).
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '../../entry/host/context.ts';
import { failing, type CheckFailed } from '../../utils/errors.ts';
import { check, type SecretsState } from './utils/apply.ts';

export class SecretsApplier extends Context.Service<
  SecretsApplier,
  { readonly check: (state: SecretsState) => Effect.Effect<void, CheckFailed> }
>()('agentlab/host/secrets/SecretsApplier') {
  static readonly layer: Layer.Layer<SecretsApplier, never, HostContext> = Layer.effect(
    SecretsApplier,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      return SecretsApplier.of({
        check: (state) =>
          Effect.tryPromise({ try: () => check(host, state), catch: failing('secrets') }).pipe(
            wide('host.secrets.check'),
          ),
      });
    }),
  );
}
