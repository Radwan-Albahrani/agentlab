// `agentctl doctor`: every check the cluster depends on, each with its fix. The command (command.ts) runs the checks of
// the services in order; main.ts imports it by path.
import { Effect, Layer } from 'effect';
import type { Cluster } from '@/core/config.ts';
import { Config } from '@/core/config.ts';
import { Lock } from '@/core/lock.ts';
import { Steps } from '@/core/steps.ts';
import { Treehash } from '@/core/treehash.ts';
import { Util } from '@/core/util.ts';
import { edge } from '@/core/utils/edge.ts';
import { Verified } from '@/core/verified.ts';
import { ApplyLayer } from '@/features/apply/index.ts';
import { StacksLayer, type Check } from '@/features/stacks/index.ts';
import { UpdatesLayer } from '@/features/updates/index.ts';
import { DoctorCommand, type DoctorRun } from './command.ts';
import { DoctorHostService } from './host.service.ts';
import { DoctorNetworkService } from './network.service.ts';
import { DoctorProbeService } from './probe.service.ts';
import { DoctorSafeguardsService } from './safeguards.service.ts';
import { DoctorStacksService } from './stacks.service.ts';
import { DoctorStorageService } from './storage.service.ts';
import { DoctorWslService } from './wsl.service.ts';

const base = Layer.mergeAll(DoctorProbeService.layer, DoctorWslService.layer);

const checks = Layer.mergeAll(
  DoctorStorageService.layer,
  DoctorSafeguardsService.layer,
  DoctorNetworkService.layer,
  DoctorStacksService.layer,
).pipe(Layer.provideMerge(base));

// The doctor command and its services; needs the core, the stacks, apply and the updates.
export const DoctorLayer = DoctorCommand.layer.pipe(
  Layer.provideMerge(DoctorHostService.layer),
  Layer.provideMerge(checks),
);

export { DoctorHostService, type DoctorHost } from './host.service.ts';
export { DoctorNetworkService, type DoctorNetwork } from './network.service.ts';
export { DoctorProbeService, type DoctorProbe } from './probe.service.ts';
export { DoctorSafeguardsService, type DoctorSafeguards } from './safeguards.service.ts';
export { DoctorStacksService, type DoctorStacks } from './stacks.service.ts';
export { DoctorStorageService, type DoctorStorage } from './storage.service.ts';
export { DoctorWslService, type DoctorWsl } from './wsl.service.ts';

// for the code that is not on Effect yet (deleted with its last caller)
const live = DoctorLayer.pipe(
  Layer.provideMerge(DoctorCommand.updatesLayer),
  Layer.provideMerge(ApplyLayer),
  Layer.provideMerge(UpdatesLayer),
  Layer.provideMerge(StacksLayer),
  Layer.provideMerge(
    Layer.mergeAll(Steps.layer, Verified.layer, Treehash.layer, Config.layer, Lock.layer).pipe(
      Layer.provideMerge(Util.layer),
    ),
  ),
);

let built: DoctorRun | undefined;

// The command over the live core, made on first use (the setup feature imports this one).
const command = (): DoctorRun => {
  built ??= edge.sync(
    Effect.gen(function* making() {
      return yield* DoctorCommand;
    }).pipe(Effect.provide(live)),
  );
  return built;
};

const probe = DoctorProbeService.make(Util.make());

export const doctor = {
  runAll: (cfg: Cluster): Promise<Check[]> => edge.promise(command().runAll(cfg)),
  tailscaleCli: (): string | null => edge.sync(probe.tailscaleCli),
};
