// Agent storage: the disks, their conversion to btrfs, the folders kept in the agents' pool and the disk images. The
// `storage set` command (command.ts) sets the sizes; main.ts imports it by path (apply imports this index, so the index
// cannot import the command).
import type { Budget } from '@agentlab/core/storage';
import { Effect, Layer } from 'effect';
import type { AgentCfg, Cluster } from '@/core/config.ts';
import { Lock } from '@/core/lock.ts';
import * as core from '@/core/util.ts';
import { Util, type Plan, type UtilApi } from '@/core/util.ts';
import { edge } from '@/core/utils/edge.ts';
import { deploy, type Checks } from '@/features/stacks/index.ts';
import { StorageConvertService } from './convert.service.ts';
import { StorageCopierService } from './copier.service.ts';
import { StorageDiskimagesService } from './diskimages.service.ts';
import { StorageDisksService } from './disks.service.ts';
import { StorageEnsureService } from './ensure.service.ts';
import { StorageEventsService } from './events.service.ts';
import { StorageJobService } from './job.service.ts';
import { StoragePoolfoldersService } from './poolfolders.service.ts';
import { StoragePoolmoveService } from './poolmove.service.ts';
import { StorageShrinkService } from './shrink.service.ts';
import { StorageStagedService } from './staged.service.ts';
import type { Deploy } from './utils/deploy.ts';
import * as convertUtils from './utils/convert.ts';
import * as diskimagesUtils from './utils/diskimages.ts';
import * as disksUtils from './utils/disks.ts';

// every service of the feature, each wired to those it needs (left to provide: Util, Lock, the stacks' deploy service)
const leaves = Layer.mergeAll(StorageDisksService.layer, StorageEventsService.layer, StorageCopierService.layer);
const withShrink = StorageShrinkService.layer.pipe(Layer.provideMerge(leaves));
const withParts = Layer.mergeAll(
  StorageEnsureService.layer,
  StorageStagedService.layer,
  StorageConvertService.layer,
  StorageDiskimagesService.layer,
  StoragePoolfoldersService.layer,
).pipe(Layer.provideMerge(withShrink));
const withJob = StorageJobService.layer.pipe(Layer.provideMerge(withParts));
export const StorageLayer = StoragePoolmoveService.layer.pipe(Layer.provideMerge(withJob));

export { StorageConvertService, type StorageConvert } from './convert.service.ts';
export { StorageCopierService, type StorageCopier } from './copier.service.ts';
export { StorageDiskimagesService, type StorageDiskimages } from './diskimages.service.ts';
export { StorageDisksService, type StorageDisks } from './disks.service.ts';
export { StorageEnsureService, type StorageEnsure } from './ensure.service.ts';
export { StorageEventsService, type StorageEvents } from './events.service.ts';
export { StorageJobService, type StorageJob } from './job.service.ts';
export { StoragePoolfoldersService, type PoolPlaces, type StoragePoolfolders } from './poolfolders.service.ts';
export { StoragePoolmoveService, type StoragePoolmove } from './poolmove.service.ts';
export { StorageShrinkService, type StorageShrink } from './shrink.service.ts';
export { StorageStagedService, type StorageStaged } from './staged.service.ts';

// for the code that is not on Effect yet (deleted with its last caller): the services over the live core, as the
// functions and namespaces it called before. Commands go through core/util.ts's functions, so what a test spies on there
// still takes effect, and the stacks go through the stacks' own plain functions.
const failed = (error: unknown): core.Failed | core.TimeoutExpired => error as core.Failed | core.TimeoutExpired;
const legacyUtil: UtilApi = {
  ...Util.make(),
  run: (cmd, opts) => Effect.try({ try: () => core.run(cmd, opts), catch: failed }),
  runAsync: (cmd, opts) => Effect.tryPromise({ try: () => core.runAsync(cmd, opts), catch: failed }),
  exists: (path) => Effect.sync(() => core.exists(path)),
  isMount: (path) => Effect.sync(() => core.isMount(path)),
  which: (program) => Effect.sync(() => core.which(program)),
  isRoot: Effect.sync(() => core.isRoot()),
  needRoot: (what) =>
    Effect.try({
      try: () => {
        core.needRoot(what);
      },
      catch: (error) => error as core.Failed,
    }),
  writeJson: (path, data, indent, mode) =>
    Effect.sync(() => {
      core.writeJson(path, data, indent, mode);
    }),
};
const legacyDeploy: Deploy = {
  stackContainers: (cfg, stack) => Effect.try({ try: () => deploy.stackContainers(cfg, stack), catch: failed }),
  agentBusy: (cfg, agent) => Effect.try({ try: () => deploy.agentBusy(cfg, agent), catch: failed }),
  stop: (cfg, stack, plan) => Effect.tryPromise({ try: () => deploy.stop(cfg, stack, plan), catch: failed }),
  start: (cfg, stack, plan) => Effect.tryPromise({ try: () => deploy.start(cfg, stack, plan), catch: failed }),
};
const eventsService = StorageEventsService.make();
const disksService = StorageDisksService.make(legacyUtil, legacyDeploy);
const shrinkService = StorageShrinkService.make(legacyUtil, disksService, legacyDeploy);
const ensureService = StorageEnsureService.make(legacyUtil, disksService, shrinkService);
const stagedService = StorageStagedService.make(legacyUtil, disksService, StorageCopierService.make());
const convertService = StorageConvertService.make(legacyUtil, disksService, eventsService);
const jobService = StorageJobService.make(
  legacyUtil,
  Lock.make(),
  disksService,
  shrinkService,
  stagedService,
  convertService,
  legacyDeploy,
);
const imagesService = StorageDiskimagesService.make(legacyUtil, disksService, eventsService);
const poolfoldersService = StoragePoolfoldersService.make(legacyUtil, disksService);
const poolmoveService = StoragePoolmoveService.make(legacyUtil, disksService, poolfoldersService, eventsService);

export const disks = {
  NOCOW: disksUtils.NOCOW,
  undoFile: disksUtils.undoFile,
  units: (cfg: Cluster): disksUtils.Unit[] => edge.sync(disksService.units(cfg)),
  usage: (path: string): disksUtils.Usage | null => edge.sync(disksService.usage(path)),
  stored: (cfg: Cluster): [Map<string, number>, number] => edge.sync(disksService.stored(cfg)),
  budget: (cfg: Cluster): Budget | null => edge.sync(disksService.budget(cfg)),
  mountFs: (path: string, mounts?: string): string => edge.sync(disksService.mountFs(path, mounts)),
  du: (path: string): number => edge.sync(disksService.du(path)),
  wantsNocow: (base: string, rel: string): boolean => edge.sync(disksService.wantsNocow(base, rel)),
  nocow: (base: string, rel: string): void => {
    edge.sync(disksService.nocow(base, rel));
  },
  ensure: (cfg: Cluster, plan: Plan): Promise<disksUtils.Unit[]> => edge.promise(ensureService.ensure(cfg, plan)),
  removeAgentFiles: (a: AgentCfg, plan: Plan): Promise<void> => edge.promise(disksService.removeAgentFiles(a, plan)),
};
// oxlint-disable-next-line typescript/no-namespace -- the types the old `disks` namespace held, beside the object
export declare namespace disks {
  type Unit = disksUtils.Unit;
  type Usage = disksUtils.Usage;
}
export const usage = disks.usage;

export const convert = {
  line: convertUtils.line,
  progress: (cfg: Cluster, disk: string): convertUtils.Progress | null => edge.sync(convertService.progress(cfg, disk)),
  lines: (cfg: Cluster): Map<string, [boolean, string]> => edge.sync(convertService.lines(cfg)),
  start: (cfg: Cluster, u: disksUtils.Unit, plan: Plan, configPath?: string): Promise<convertUtils.Launch | null> =>
    edge.promise(convertService.start(cfg, u, plan, configPath)),
  retry: (cfg: Cluster, disk: string, configPath: string): Promise<convertUtils.Launch> =>
    edge.promise(convertService.retry(cfg, disk, configPath)),
  job: (cfg: Cluster, disk: string): Promise<void> => edge.promise(jobService.job(cfg, disk)),
};
// oxlint-disable-next-line typescript/no-namespace -- the types the old `convert` namespace held, beside the object
export declare namespace convert {
  type Launch = convertUtils.Launch;
  type Progress = convertUtils.Progress;
  type State = convertUtils.State;
}

export const diskimages = {
  ARCHIVE: diskimagesUtils.ARCHIVE,
  gib: diskimagesUtils.gib,
  day: diskimagesUtils.day,
  removeCommand: diskimagesUtils.removeCommand,
  listing: (cfg: Cluster): diskimagesUtils.Image[] => edge.sync(imagesService.listing(cfg)),
  orphans: (cfg: Cluster): diskimagesUtils.Image[] => edge.sync(imagesService.orphans(cfg)),
  show: (cfg: Cluster): { images: diskimagesUtils.Image[] } => edge.sync(imagesService.show(cfg)),
  peek: (cfg: Cluster, name: string): Promise<diskimagesUtils.Peek> => edge.promise(imagesService.peek(cfg, name)),
  remove: (
    cfg: Cluster,
    name: string,
    yes?: boolean,
    dry?: boolean,
    archive?: string | null,
  ): Promise<diskimagesUtils.Image> => edge.promise(imagesService.remove(cfg, name, yes, dry, archive)),
};
export const gib = diskimages.gib;

export const poolfolders = {
  checks: (cfg: Cluster, c: Checks): void => {
    edge.sync(poolfoldersService.checks(cfg, c));
  },
  writeMounts: (cfg: Cluster, plan: Plan): Promise<void> => edge.promise(poolfoldersService.writeMounts(cfg, plan)),
  ensure: (cfg: Cluster, plan: Plan, configPath: string) =>
    edge.promise(poolfoldersService.ensure(cfg, plan, configPath)),
  job: (cfg: Cluster, name: string): Promise<void> => edge.promise(poolmoveService.job(cfg, name)),
};
