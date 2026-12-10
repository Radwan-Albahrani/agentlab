// `agentctl apply`: every step reads the current state and changes only what differs. The command (command.ts) runs the
// steps of the services in order; main.ts imports it by path.
import { Effect, Layer } from 'effect';
import { Config } from '@/core/config.ts';
import { Steps } from '@/core/steps.ts';
import { Treehash } from '@/core/treehash.ts';
import { Util, type Plan } from '@/core/util.ts';
import { edge } from '@/core/utils/edge.ts';
import { Verified } from '@/core/verified.ts';
import type { AgentCfg, Cluster } from '@/core/config.ts';
import { StacksLayer } from '@/features/stacks/index.ts';
import { UpdatesLayer } from '@/features/updates/index.ts';
import { ApplyCommand, type Apply } from './command.ts';
import type { Applied } from './utils/applied.ts';
import { ApplyFilesService } from './files.service.ts';
import { ApplyHostService } from './host.service.ts';
import { ApplyKeysService } from './keys.service.ts';

const services = Layer.mergeAll(ApplyFilesService.layer, ApplyHostService.layer).pipe(
  Layer.provideMerge(ApplyKeysService.layer),
);

// The apply command and its services; needs the core, the stacks and the updates.
export const ApplyLayer = ApplyCommand.layer.pipe(Layer.provideMerge(services));

export { ApplyFilesService, type ApplyFiles } from './files.service.ts';
export { ApplyHostService, type ApplyHost } from './host.service.ts';
export { ApplyKeysService, type ApplyKeys } from './keys.service.ts';
export {
  BRIDGED_SEED,
  companionList,
  FIREWALL_UNIT,
  HOST_SERVICES,
  SIGN_INS,
  type Applied,
  type CompanionEntry,
} from './utils/applied.ts';

// for the code that is not on Effect yet (deleted with its last caller)
const live = ApplyLayer.pipe(
  Layer.provideMerge(UpdatesLayer.pipe(Layer.provideMerge(StacksLayer))),
  Layer.provideMerge(
    Layer.mergeAll(Steps.layer, Verified.layer, Treehash.layer, Config.layer).pipe(Layer.provideMerge(Util.layer)),
  ),
);

let built: Apply | undefined;

// The command over the live core, made on first use (the stacks and updates features import this one).
const command = (): Apply => {
  built ??= edge.sync(
    Effect.gen(function* making() {
      return yield* ApplyCommand;
    }).pipe(Effect.provide(live)),
  );
  return built;
};

export const apply = (
  cfg: Cluster,
  configPath: string,
  dry = false,
  stack: string | null = null,
  build = false,
  only: ReadonlySet<string> | null = null,
  force = false,
  inPlace = true,
): Promise<Applied> => edge.promise(command().apply(cfg, configPath, dry, stack, build, only, force, inPlace));

export const adopt = (a: AgentCfg, plan: Plan): Promise<boolean> => edge.promise(command().adopt(a, plan));
