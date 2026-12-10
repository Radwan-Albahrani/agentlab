// What keeps the host healthy: earlyoom, the systemd safeguards, the cleaning of Docker and the WSL host's Windows tasks.
// The services do each one's work (apply calls them); what they are made of is in utils/.
import type { Cluster } from '@/core/config.ts';
import { Effect, Layer } from 'effect';
import * as core from '@/core/util.ts';
import { Util, type Failed, type Plan, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import { edge } from '@/core/utils/edge.ts';
import { Verified } from '@/core/verified.ts';
import type { images } from '@/features/stacks/index.ts';
import { SafeguardsEarlyoomService, type EarlyoomHost } from './earlyoom.service.ts';
import { SafeguardsStoragegcService, type StoragegcHost } from './storagegc.service.ts';
import { SafeguardsUnitsService, type UnitsHost } from './units.service.ts';
import { SafeguardsWslhostService, type WslHost } from './wslhost.service.ts';
import * as earlyoomUtils from './utils/earlyoom.ts';
import * as safeguardsUtils from './utils/safeguards.ts';
import * as storagegcUtils from './utils/storagegc.ts';
import * as wslhostUtils from './utils/wslhost.ts';

export {
  SafeguardsEarlyoomService,
  SafeguardsStoragegcService,
  SafeguardsUnitsService,
  SafeguardsWslhostService,
  type EarlyoomHost,
  type StoragegcHost,
  type UnitsHost,
  type WslHost,
};
export type { SafeguardsEarlyoom } from './earlyoom.service.ts';
export type { SafeguardsStoragegc } from './storagegc.service.ts';
export type { SafeguardsUnits } from './units.service.ts';
export type { SafeguardsWslhost } from './wslhost.service.ts';

// the services of the feature (left to provide: Util, Verified)
const gc = SafeguardsStoragegcService.layer.pipe(Layer.provideMerge(SafeguardsWslhostService.layer));
export const SafeguardsLayer = Layer.mergeAll(SafeguardsEarlyoomService.layer, SafeguardsUnitsService.layer).pipe(
  Layer.provideMerge(gc),
);

// for the code that is not on Effect yet (deleted with its last caller): the services over the live core, as the
// namespaces it called before. Commands go through core/util.ts's `run`, so what a caller spies on there takes effect;
// each `host` object is what a caller may replace.
const util: UtilApi = {
  ...Util.make(),
  run: (cmd, opts) =>
    Effect.try({ try: () => core.run(cmd, opts), catch: (error) => error as Failed | TimeoutExpired }),
  exists: (path) => Effect.sync(() => core.exists(path)),
};
const verified = Verified.make(util);

const earlyoomHost = SafeguardsEarlyoomService.host(util);
const earlyoomService = SafeguardsEarlyoomService.make(util, {
  installed: Effect.sync(() => earlyoom.host.installed()),
  active: Effect.sync(() => earlyoom.host.active()),
  enabled: Effect.sync(() => earlyoom.host.enabled()),
});

export const earlyoom = {
  ...earlyoomUtils,
  // what it asks the machine; a caller may replace these
  host: {
    installed: (): boolean => edge.sync(earlyoomHost.installed),
    active: (): boolean => edge.sync(earlyoomHost.active),
    enabled: (): boolean => edge.sync(earlyoomHost.enabled),
  },
  ensure: (plan: Plan, aptInstall: (packages: string[]) => void): Promise<void> =>
    edge.promise(
      earlyoomService.ensure(plan, (packages) =>
        Effect.sync(() => {
          aptInstall(packages);
        }),
      ),
    ),
};

const unitsHost = SafeguardsUnitsService.host(util);
const unitsService = SafeguardsUnitsService.make(util, {
  active: (unit) => Effect.sync(() => safeguards.host.active(unit)),
  enabled: (unit) => Effect.sync(() => safeguards.host.enabled(unit)),
  ramBytes: Effect.sync(() => safeguards.host.ramBytes()),
  hasWatchdog: Effect.sync(() => safeguards.machine.hasWatchdog()),
});

export const safeguards = {
  ...safeguardsUtils,
  host: {
    active: (unit: string): boolean => edge.sync(unitsHost.active(unit)),
    enabled: (unit: string): boolean => edge.sync(unitsHost.enabled(unit)),
    ramBytes: (): number => edge.sync(unitsHost.ramBytes),
  },
  machine: { hasWatchdog: (): boolean => edge.sync(unitsHost.hasWatchdog) },
  trimPaths: (cfg: Cluster): string[] => edge.sync(unitsService.trimPaths(cfg)),
  ensureAutoheal: (cfg: Pick<Cluster, 'data'>, plan: Plan): Promise<void> =>
    edge.promise(unitsService.ensureAutoheal(cfg, plan)),
  ensureZram: (plan: Plan): Promise<void> => edge.promise(unitsService.ensureZram(plan)),
  ensureCacheTrim: (plan: Plan, wsl: boolean): Promise<void> => edge.promise(unitsService.ensureCacheTrim(plan, wsl)),
  ensureReserve: (plan: Plan): Promise<void> => edge.promise(unitsService.ensureReserve(plan)),
  ensureWatchdog: (plan: Plan, wsl: boolean): Promise<void> => edge.promise(unitsService.ensureWatchdog(plan, wsl)),
  ensureJournald: (plan: Plan): Promise<void> => edge.promise(unitsService.ensureJournald(plan)),
  ensureBuildkitGc: (cfg: Cluster, plan: Plan): Promise<void> => edge.promise(unitsService.ensureBuildkitGc(cfg, plan)),
  ensureFstrim: (cfg: Cluster, plan: Plan): Promise<void> => edge.promise(unitsService.ensureFstrim(cfg, plan)),
  ensure: (cfg: Cluster, plan: Plan, wsl: boolean): Promise<void> => edge.promise(unitsService.ensure(cfg, plan, wsl)),
};

const wslLive = SafeguardsWslhostService.host(util);
const wslDispatch: WslHost = {
  isWsl: Effect.sync(() => wslhost.host.isWsl()),
  canRun: (path) => Effect.sync(() => wslhost.host.canRun(path)),
  mnt: Effect.sync(() => wslhost.host.mnt),
  write: (script) =>
    Effect.try({
      try: () => {
        wslhost.host.write(script);
      },
      catch: (error) => error as NodeJS.ErrnoException,
    }),
  initDistro: Effect.sync(() => wslhost.host.initDistro()),
  rootDisk: Effect.sync(() => wslhost.host.rootDisk()),
  trim: Effect.sync(() => {
    wslhost.host.trim();
  }),
  ps: (command, timeout) => Effect.try({ try: () => wslhost.ps(command, timeout), catch: (e) => e as TimeoutExpired }),
};
const wslService = SafeguardsWslhostService.make(util, verified, wslDispatch);

export const wslhost = {
  ...wslhostUtils,
  host: {
    mnt: wslhostUtils.MNT as string,
    isWsl: (): boolean => edge.sync(wslLive.isWsl),
    canRun: (path: string): boolean => edge.sync(wslLive.canRun(path)),
    write: (script: wslhostUtils.Script): void => {
      edge.sync(wslLive.write(script));
    },
    initDistro: (): string => edge.sync(wslLive.initDistro),
    rootDisk: (): { size: number; used: number } | null => edge.sync(wslLive.rootDisk),
    trim: (): void => {
      edge.sync(wslLive.trim);
    },
  },
  linuxPath: (windows: string): string => wslhostUtils.linuxPath(windows, wslhost.host.mnt),
  isWsl: (): boolean => wslhost.host.isWsl(),
  distro: (cfg: Cluster, save = true): string => edge.sync(wslService.distro(cfg, save)),
  ps: (command: string, timeout = 120): [number, string] => edge.sync(wslLive.ps(command, timeout)),
  diskCap: (cfg: Cluster): { bytes: number; held: string } => edge.sync(wslService.diskCap(cfg)),
  scripts: (cfg: Cluster, name: string): wslhostUtils.Script[] => edge.sync(wslService.scripts(cfg, name)),
  tasks: (names: string[]): { admin: boolean; tasks: wslhostUtils.Task[] } => edge.sync(wslService.tasks(names)),
  ensure: (cfg: Cluster, plan: Plan): Promise<void> => edge.promise(wslService.ensure(cfg, plan)),
  remove: (plan: Plan, why: string): Promise<void> => edge.promise(wslService.remove(plan, why)),
  requestCompaction: (cfg: Cluster, freed: number, what: string): boolean =>
    edge.sync(wslService.requestCompaction(cfg, freed, what)),
};
// oxlint-disable-next-line typescript/no-namespace -- the types the old `wslhost` namespace held, beside the object
export declare namespace wslhost {
  type Task = wslhostUtils.Task;
  type Script = wslhostUtils.Script;
  type Compaction = wslhostUtils.Compaction;
  type WatchdogEvent = wslhostUtils.WatchdogEvent;
  type WatchdogState = wslhostUtils.WatchdogState;
}

const gcLive = SafeguardsStoragegcService.host();
const gcService = SafeguardsStoragegcService.make(util, wslService, {
  df: Effect.sync(() => storagegc.host.df()),
  budget: (cfg) => Effect.sync(() => storagegc.host.budget(cfg)),
  measured: (cfg) => Effect.sync(() => storagegc.host.measured(cfg)),
  cache: (cfg, df) => Effect.sync(() => storagegc.host.cache(cfg, df)),
});

export const storagegc = {
  ...storagegcUtils,
  // what the GC reads from the host; a caller may replace these
  host: {
    df: () => edge.sync(gcLive.df),
    budget: (cfg: Cluster) => edge.sync(gcLive.budget(cfg)),
    measured: (cfg: Cluster) => edge.sync(gcLive.measured(cfg)),
    cache: (cfg: Cluster, df: Parameters<StoragegcHost['cache']>[1]) => edge.sync(gcLive.cache(cfg, df)),
  },
  clean: (cfg: Cluster, plan: Plan): Promise<storagegcUtils.Cleaned> => edge.promise(gcService.clean(cfg, plan)),
  growth: (cfg: Cluster, names: readonly images.ImageName[]): number => edge.sync(gcService.growth(cfg, names)),
  guard: (cfg: Cluster, plan: Plan, what: string, adding = 0, cleanFirst = true): Promise<void> =>
    edge.promise(gcService.guard(cfg, plan, what, adding, cleanFirst)),
};
// oxlint-disable-next-line typescript/no-namespace -- the types the old `storagegc` namespace held, beside the object
export declare namespace storagegc {
  type Cleaned = storagegcUtils.Cleaned;
}
