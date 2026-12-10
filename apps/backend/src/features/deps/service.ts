// The dependency upgrade (the host's daily `deps-upgrade` job): versions past their grace period tried together in a
// sandbox, accepted into the next release when the checks pass, held back with why when they do not. The hub reads what
// it held back, and its last run, through `held`.
import type { DepsRun, HeldUpdate } from '@agentlab/core/host';
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '@/entry/host/context.ts';
import { failing, type CheckFailed } from '@/utils/errors.ts';
import { DepsRepository } from './repository.ts';
import { depsUpgrade, type Advanced, type DepsEnv } from './utils/upgrade.ts';

export class DepsService extends Context.Service<
  DepsService,
  {
    readonly upgrade: (env: DepsEnv) => Effect.Effect<Advanced, CheckFailed>;
    readonly held: (retryAt: number | null) => Effect.Effect<{ held: HeldUpdate[]; run: DepsRun | null }>;
  }
>()('agentlab/deps/DepsService') {
  static readonly layer: Layer.Layer<DepsService, never, HostContext> = Layer.effect(
    DepsService,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      const repository = yield* DepsRepository;
      return DepsService.of({
        upgrade: (env) =>
          Effect.tryPromise({ try: () => depsUpgrade(host, env), catch: failing('deps upgrade') }).pipe(
            wide('host.deps.upgrade'),
          ),
        held: (retryAt) =>
          Effect.all({ held: repository.held(retryAt), run: repository.lastRun }, { concurrency: 'unbounded' }),
      });
    }),
  ).pipe(Layer.provide(DepsRepository.layer));
}
