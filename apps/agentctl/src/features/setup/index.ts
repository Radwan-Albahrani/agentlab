// `agentctl setup`, `init`, `install` and the host checks. The setup command (command.ts) runs the services in order;
// main.ts imports it by path (doctor and apply import this index, so the index cannot import the command).
import { Effect, Layer } from 'effect';
import { Config, type Cluster } from '@/core/config.ts';
import { Steps } from '@/core/steps.ts';
import { Treehash } from '@/core/treehash.ts';
import { Util, type Plan } from '@/core/util.ts';
import { edge } from '@/core/utils/edge.ts';
import { Verified } from '@/core/verified.ts';
import { StacksLayer } from '@/features/stacks/index.ts';
import { SetupAskService } from './ask.service.ts';
import { SetupInitService, type SetupInit } from './init.service.ts';
import { SetupInstallService, type SetupInstall } from './install.service.ts';
import { SetupPreflightService, type SetupPreflight } from './preflight.service.ts';
import type { EditOptions, GetGroup, InitOptions } from './utils/init.ts';
import { BUN, HOST_VALKEY, RELEASE } from './utils/install.ts';
import { BASE, JRES } from './utils/preflight.ts';

// The services of setup (the command is built over them); needs the core and the stacks.
export const SetupLayer = Layer.mergeAll(SetupAskService.layer, SetupInitService.layer).pipe(
  Layer.provideMerge(SetupInstallService.layer),
  Layer.provideMerge(SetupPreflightService.layer),
);

export { SetupAskService, type SetupAsk } from './ask.service.ts';
export { SetupConfigService, type SetupConfig, type SetupConfigLegacy } from './config.service.ts';
export { SetupInitService, type SetupInit } from './init.service.ts';
export { SetupInstallService, type InstallLegacy, type SetupInstall } from './install.service.ts';
export { SetupPreflightService, type SetupPreflight } from './preflight.service.ts';
export { BUN, HOST_VALKEY, RELEASE, stepEnv, stepVars } from './utils/install.ts';
export { GROUP, type EditResult, type InitResult } from './utils/init.ts';
export { REACH, type Flags } from './utils/setup.ts';
export type { Problem } from './utils/preflight.ts';

// for the code that is not on Effect yet (deleted with its last caller)
const live = SetupLayer.pipe(
  Layer.provideMerge(StacksLayer),
  Layer.provideMerge(
    Layer.mergeAll(Steps.layer, Verified.layer, Treehash.layer, Config.layer).pipe(Layer.provideMerge(Util.layer)),
  ),
);

interface Built {
  install: SetupInstall;
  init: SetupInit;
  preflight: SetupPreflight;
}

let built: Built | undefined;

// The services over the live core, made on first use.
const services = (): Built => {
  built ??= edge.sync(
    Effect.gen(function* making() {
      return {
        install: yield* SetupInstallService,
        init: yield* SetupInitService,
        preflight: yield* SetupPreflightService,
      };
    }).pipe(Effect.provide(live)),
  );
  return built;
};

export const install = {
  BUN,
  RELEASE,
  HOST_VALKEY,
  unitsKey: (cfg: Cluster, configPath: string): string => edge.sync(services().install.unitsKey(cfg, configPath)),
  units: (cfg: Cluster, configPath: string, plan: Plan): void => {
    edge.sync(services().install.units(cfg, configPath, plan));
  },
  basePackages: (plan: Plan): Promise<void> => edge.promise(services().install.basePackages(plan)),
  aptInstall: (packages: string[]): void => {
    edge.sync(services().install.aptInstall(packages));
  },
  tunnelFirst: (cfg: Cluster, env: Record<string, string | undefined>, configPath: string): Promise<void> =>
    edge.promise(services().install.tunnelFirst(cfg, env, configPath)),
  steps: (): string[] => edge.sync(services().install.steps()),
  install: (
    cfg: Cluster,
    configPath: string,
    only: string[] | null = null,
    skipImages = false,
  ): Promise<{ steps: string[] }> => edge.promise(services().install.install(cfg, configPath, only, skipImages)),
};

export const init = {
  getGroup: (name: string) => edge.sync(services().init.getGroup(name)),
  group: (plan: Plan, name: string, user: string, get?: GetGroup): Promise<boolean> =>
    edge.promise(services().init.group(plan, name, user, get)),
  init: (configPath: string, opts?: InitOptions) => edge.promise(services().init.init(configPath, opts)),
  edit: (configPath: string, opts?: EditOptions) => edge.sync(services().init.edit(configPath, opts)),
};

export const preflight = {
  BASE,
  JRES,
  candidate: (pkg: string): boolean => edge.sync(services().preflight.candidate(pkg)),
  missingBase: (): string[] => edge.sync(services().preflight.missingBase()),
  jre: (): string => edge.sync(services().preflight.jre()),
  problems: (cfg: Cluster, refresh = false) => edge.sync(services().preflight.problems(cfg, refresh)),
};
