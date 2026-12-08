// Changed secret files applied where they are used, by secrets-map.json's rules (and the extra secrets' narrow ones).
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '../../../host/utils/context.ts';
import { failing, type CheckFailed } from '../../../host/utils/errors.ts';
import { check, type SecretsState } from './utils/secrets.ts';

export class SecretsService extends Context.Service<
  SecretsService,
  { readonly check: (state: SecretsState) => Effect.Effect<void, CheckFailed> }
>()('agentlab/host/secrets/SecretsService') {
  static readonly layer: Layer.Layer<SecretsService, never, HostContext> = Layer.effect(
    SecretsService,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      return SecretsService.of({
        check: (state) =>
          Effect.tryPromise({ try: () => check(host, state), catch: failing('secrets') }).pipe(
            wide('host.secrets.check'),
          ),
      });
    }),
  );
}
