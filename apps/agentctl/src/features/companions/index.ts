// Companions and their template. The companion command (command.ts) creates and removes them; main.ts imports it by
// path (apply imports this index, so the index cannot import the command).
import { Effect, Layer } from 'effect';
import { Config, type Cluster, type CompanionCfg } from '@/core/config.ts';
import { Steps } from '@/core/steps.ts';
import { Treehash } from '@/core/treehash.ts';
import { Util, type Json, type Plan } from '@/core/util.ts';
import { edge } from '@/core/utils/edge.ts';
import { Verified } from '@/core/verified.ts';
import { StacksLayer } from '@/features/stacks/index.ts';
import { CompanionsArchiveService, type CompanionsArchive } from './archive.service.ts';
import { CompanionsBuildService, type CompanionsBuild } from './build.service.ts';
import { CompanionsCheckoutService } from './checkout.service.ts';
import { CompanionsRunService } from './run.service.ts';
import { CompanionsStateService, type CompanionsState } from './state.service.ts';
import { CompanionsTemplateService, type CompanionsTemplate } from './template.service.ts';
import * as templateUtils from './utils/template.ts';

const leaves = Layer.mergeAll(
  CompanionsBuildService.layer,
  CompanionsStateService.layer,
  CompanionsArchiveService.layer,
);
const withCheckout = CompanionsCheckoutService.layer.pipe(Layer.provideMerge(leaves));
const withRun = CompanionsRunService.layer.pipe(Layer.provideMerge(withCheckout));

// The services of the companions; needs the core and the stacks.
export const CompanionsLayer = CompanionsTemplateService.layer.pipe(Layer.provideMerge(withRun));

export { CompanionsArchiveService, type CompanionsArchive } from './archive.service.ts';
export { CompanionsBuildService, type CompanionsBuild } from './build.service.ts';
export { CompanionsCheckoutService, type CompanionsCheckout } from './checkout.service.ts';
export { CompanionsRunService, type CompanionsRun } from './run.service.ts';
export { CompanionsStateService, type CompanionsState, type CompanionsStateLegacy } from './state.service.ts';
export { CompanionsTemplateService, type CompanionsTemplate } from './template.service.ts';
export type { Checkout, Inside, Scratch } from './utils/checkout.ts';
export { PREBUILT, type Outcome, type Parts, type Result } from './utils/template.ts';

// for the code that is not on Effect yet (deleted with its last caller)
const live = CompanionsLayer.pipe(
  Layer.provideMerge(StacksLayer),
  Layer.provideMerge(
    Layer.mergeAll(Steps.layer, Verified.layer, Treehash.layer, Config.layer).pipe(Layer.provideMerge(Util.layer)),
  ),
);

interface Built {
  template: CompanionsTemplate;
  build: CompanionsBuild;
  state: CompanionsState;
  archives: CompanionsArchive;
}

let built: Built | undefined;

// The services over the live core, made on first use.
const services = (): Built => {
  built ??= edge.sync(
    Effect.gen(function* making() {
      return {
        template: yield* CompanionsTemplateService,
        build: yield* CompanionsBuildService,
        state: yield* CompanionsStateService,
        archives: yield* CompanionsArchiveService,
      };
    }).pipe(Effect.provide(live)),
  );
  return built;
};

export const template = {
  statePath: templateUtils.statePath,
  mountMap: templateUtils.mountMap,
  mergeAsk: templateUtils.mergeAsk,
  portAsk: templateUtils.portAsk,
  writeTemplate: (dst: string): void => {
    edge.sync(services().build.writeTemplate(dst));
  },
  version: (): string => edge.sync(services().build.version()),
  status: (cfg: Cluster, comp: CompanionCfg): Json | null => edge.sync(services().state.status(cfg, comp)),
  summary: (cfg: Cluster): string[] => edge.sync(services().state.summary(cfg)),
  foldRecords: (cfg: Cluster): void => {
    edge.sync(services().state.foldRecords(cfg));
  },
  updateOne: (cfg: Cluster, comp: CompanionCfg, dry = false): Promise<templateUtils.Result> =>
    edge.promise(services().template.updateOne(cfg, comp, dry)),
  ownChanges: (cfg: Cluster, comp: CompanionCfg, paths: string[]): Promise<string[] | string> =>
    edge.promise(services().template.ownChanges(cfg, comp, paths)),
  updateAll: (cfg: Cluster, plan: Plan): Promise<Record<string, templateUtils.Result>> =>
    edge.promise(services().template.updateAll(cfg, plan)),
};
// oxlint-disable-next-line typescript/no-namespace -- the types the old `template` namespace held, beside the object
export declare namespace template {
  type Result = templateUtils.Result;
  type Outcome = templateUtils.Outcome;
}

export const archive = (folder: string, name: string, plan: Plan): Promise<void> =>
  edge.promise(services().archives.archive(folder, name, plan));
