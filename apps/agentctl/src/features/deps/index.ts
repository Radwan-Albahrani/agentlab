// What the host's dependency upgrades left for status and doctor: the last run and the packages held back.
import { Effect, Layer } from 'effect';
import type { Cluster } from '@/core/config.ts';
import { Util } from '@/core/util.ts';
import { edge } from '@/core/utils/edge.ts';
import { StacksPinsService } from '@/features/stacks/index.ts';
import { DepsService, type Deps } from './service.ts';
import * as depsUtils from './utils/deps.ts';

// The dependencies service; needs the core and the stacks' pins.
export const DepsLayer = DepsService.layer;

export { DepsService, type Deps } from './service.ts';
export type { Dependencies, Held } from './utils/deps.ts';

// for the code that is not on Effect yet (deleted with its last caller)
const live = DepsLayer.pipe(Layer.provideMerge(StacksPinsService.layer), Layer.provideMerge(Util.layer));

let built: Deps | undefined;

// The service over the live core, made on first use.
const service = (): Deps => {
  built ??= edge.sync(
    Effect.gen(function* making() {
      return yield* DepsService;
    }).pipe(Effect.provide(live)),
  );
  return built;
};

export const deps = {
  ...depsUtils,
  held: (cfg: Cluster, root?: string): depsUtils.Held[] => edge.sync(service().held(cfg, root)),
  read: (cfg: Cluster): depsUtils.Dependencies => edge.sync(service().read(cfg)),
};
// oxlint-disable-next-line typescript/no-namespace -- the types the old `deps` namespace held, beside the object
export declare namespace deps {
  type Dependencies = depsUtils.Dependencies;
  type Held = depsUtils.Held;
}
