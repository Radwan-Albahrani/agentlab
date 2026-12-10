// `agentctl update` and the reload of the services onto a new release. The update command (command.ts) runs the parts
// the services here do; main.ts imports it by path (apply imports this index, so the index cannot import the command).
import { Effect, Layer } from 'effect';
import { Config, type Cluster } from '@/core/config.ts';
import { Steps } from '@/core/steps.ts';
import { Treehash } from '@/core/treehash.ts';
import { Util, type Plan } from '@/core/util.ts';
import { edge } from '@/core/utils/edge.ts';
import { Verified } from '@/core/verified.ts';
import { StacksLayer } from '@/features/stacks/index.ts';
import { UpdatesAgentreloadService } from './agentreload.service.ts';
import { UpdatesCodekeyService } from './codekey.service.ts';
import { UpdatesOverlayService } from './overlay.service.ts';
import { UpdatesReloadService, type UpdatesReload } from './reload.service.ts';
import { UpdatesRolloutService } from './rollout.service.ts';
import { UpdatesSafeupdateService } from './safeupdate.service.ts';
import type { Reloaded } from './utils/reload.ts';
import { statePath, type UpdateRecord } from './utils/update.ts';

// The services of the update; needs the core and the stacks.
export const UpdatesLayer = Layer.mergeAll(
  UpdatesOverlayService.layer,
  UpdatesSafeupdateService.layer,
  UpdatesRolloutService.layer,
  UpdatesReloadService.layer,
).pipe(Layer.provideMerge(UpdatesAgentreloadService.layer), Layer.provideMerge(UpdatesCodekeyService.layer));

export { UpdatesAgentreloadService, type UpdatesAgentreload } from './agentreload.service.ts';
export { UpdatesCodekeyService, type UpdatesCodekey } from './codekey.service.ts';
export { UpdatesOverlayService, type UpdatesOverlay } from './overlay.service.ts';
export { UpdatesReloadService, type UpdatesReload } from './reload.service.ts';
export { UpdatesRolloutService, type UpdatesRollout } from './rollout.service.ts';
export { UpdatesSafeupdateService, type UpdatesSafeupdate } from './safeupdate.service.ts';
export { Progress, type Step, type UpdateEvent, type UpdateState } from './machine.ts';
export type { Reloaded } from './utils/reload.ts';
export type { Change } from './utils/rollout.ts';
export type { AgentStep, OnBusy, Outcome, UpdateOptions, UpdateRecord, Waited } from './utils/update.ts';

// for the code that is not on Effect yet (deleted with its last caller)
const live = UpdatesLayer.pipe(
  Layer.provideMerge(StacksLayer),
  Layer.provideMerge(
    Layer.mergeAll(Steps.layer, Verified.layer, Treehash.layer, Config.layer).pipe(Layer.provideMerge(Util.layer)),
  ),
);

let built: UpdatesReload | undefined;

// The reload over the live core, made on first use.
const reloading = (): UpdatesReload => {
  built ??= edge.sync(
    Effect.gen(function* making() {
      return yield* UpdatesReloadService;
    }).pipe(Effect.provide(live)),
  );
  return built;
};

const util = Util.make();

export const reload = {
  reload: (cfg: Cluster, plan: Plan): Promise<Reloaded> => edge.promise(reloading().reload(cfg, plan)),
  currentRelease: (link?: string): Promise<{ dir: string; name: string } | null> =>
    edge.promise(reloading().currentRelease(link)),
};

export const update = {
  // state/update.json: the last update's outcome
  last: (cfg: Cluster): UpdateRecord => edge.sync(util.loadObject(statePath(cfg))),
};
