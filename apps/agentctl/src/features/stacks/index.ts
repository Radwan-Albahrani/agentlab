import type { Call, Input, Output } from '@agentlab/core';
import { Effect, Layer } from 'effect';
import type { AgentCfg, Cluster } from '@/core/config.ts';
import { Steps } from '@/core/steps.ts';
import { Treehash } from '@/core/treehash.ts';
import * as core from '@/core/util.ts';
import { Util, type Plan, type Sleep, type UtilApi } from '@/core/util.ts';
import { edge } from '@/core/utils/edge.ts';
import { StacksBuilderService } from './builder.service.ts';
import { StacksChannelsService } from './channels.service.ts';
import { StacksCommandsService } from './commands.service.ts';
import { StacksCoolifyService, type CoolifyApi } from './coolify.service.ts';
import { StacksDeployService, type SettleOptions } from './deploy.service.ts';
import { StacksHealthService } from './health.service.ts';
import { StacksImagesService } from './images.service.ts';
import { StacksLayoutService } from './layout.service.ts';
import { StacksPinsService } from './pins.service.ts';
import { StacksQueueFoldersService } from './queuefolders.service.ts';
import { StacksQueuesService } from './queues.service.ts';
import { StacksReleaseService } from './release.service.ts';
import { StacksRenderService } from './render.service.ts';
import * as builderUtils from './utils/builder.ts';
import * as channelsUtils from './utils/channels.ts';
import * as composeUtils from './utils/compose.ts';
import * as coolifyUtils from './utils/coolify.ts';
import * as deployUtils from './utils/deploy.ts';
import * as healthUtils from './utils/health.ts';
import * as imagesUtils from './utils/images.ts';
import * as layoutUtils from './utils/layout.ts';
import * as pinsUtils from './utils/pins.ts';
import * as queuesUtils from './utils/queues.ts';
import * as renderUtils from './utils/render.ts';

export {
  StacksBuilderService,
  StacksChannelsService,
  StacksCommandsService,
  StacksCoolifyService,
  StacksDeployService,
  StacksHealthService,
  StacksImagesService,
  StacksLayoutService,
  StacksPinsService,
  StacksQueueFoldersService,
  StacksQueuesService,
  StacksReleaseService,
  StacksRenderService,
};
export type { CoolifyApi, SettleOptions };
export type { StacksBuilder } from './builder.service.ts';
export type { StacksChannels } from './channels.service.ts';
export type { StacksCommands } from './commands.service.ts';
export type { StacksCoolify } from './coolify.service.ts';
export type { StacksDeploy } from './deploy.service.ts';
export type { StacksHealth } from './health.service.ts';
export type { StacksImages } from './images.service.ts';
export type { StacksLayout } from './layout.service.ts';
export type { StacksPins } from './pins.service.ts';
export type { StacksQueueFolders } from './queuefolders.service.ts';
export type { StacksQueues } from './queues.service.ts';
export type { StacksRelease } from './release.service.ts';
export type { StacksRender } from './render.service.ts';
export { type StackKind } from './utils/coolify.ts';
export { Checks, type Check } from './utils/health.ts';
export { HOST_QUEUE, HOST_QUEUE_SOCKET } from './utils/queues.ts';

// every service of the feature, each wired to those it needs (left to provide: Util, Treehash, Steps)
const leaves = Layer.mergeAll(
  StacksPinsService.layer,
  StacksBuilderService.layer,
  StacksCoolifyService.layer,
  StacksLayoutService.layer,
  StacksQueuesService.layer,
  StacksQueueFoldersService.layer,
  StacksChannelsService.layer,
  StacksCommandsService.layer,
);
const withImages = StacksImagesService.layer.pipe(Layer.provideMerge(leaves));
const withRelease = StacksReleaseService.layer.pipe(Layer.provideMerge(withImages));
const withDeploy = StacksDeployService.layer.pipe(Layer.provideMerge(withRelease));
const withRender = StacksRenderService.layer.pipe(Layer.provideMerge(withDeploy));
export const StacksLayer = StacksHealthService.layer.pipe(Layer.provideMerge(withRender));

// for the code that is not on Effect yet (deleted with its last caller): the services over the live core, as the
// functions and namespaces it called before. Commands go through core/util.ts's functions, so what it spies on there
// still takes effect.
const legacyUtil: UtilApi = {
  ...Util.make(),
  run: (cmd, opts) =>
    Effect.try({ try: () => core.run(cmd, opts), catch: (error) => error as core.Failed | core.TimeoutExpired }),
  runAsync: (cmd, opts) =>
    Effect.tryPromise({
      try: () => core.runAsync(cmd, opts),
      catch: (error) => error as core.Failed | core.TimeoutExpired,
    }),
  exists: (path) => Effect.sync(() => core.exists(path)),
  writeJson: (path, data, indent, mode) =>
    Effect.sync(() => {
      core.writeJson(path, data, indent, mode);
    }),
};
const treehash = Treehash.make();
const pinsService = StacksPinsService.make(legacyUtil);
const builderService = StacksBuilderService.make(legacyUtil);
const coolifyService = StacksCoolifyService.make(legacyUtil);
const layoutService = StacksLayoutService.make(legacyUtil);
const queuesService = StacksQueuesService.make(legacyUtil);
const queueFoldersService = StacksQueueFoldersService.make(legacyUtil);
const channelsService = StacksChannelsService.make(legacyUtil);
const imagesService = StacksImagesService.make(legacyUtil, Steps.make(false), treehash, pinsService, builderService);
const deployService = StacksDeployService.make(legacyUtil, coolifyService, imagesService);
const renderService = StacksRenderService.make(legacyUtil, pinsService);
const healthService = StacksHealthService.make(legacyUtil, Steps.make(false), deployService, renderService);

// the util with the clock a caller handed in (the old functions took `sleep` and `now` for their tests)
const clocked = (sleep?: Sleep, now?: () => number): UtilApi => ({
  ...legacyUtil,
  ...(sleep ? { sleep: (seconds: number) => Effect.promise(() => sleep(seconds)) } : {}),
  ...(now ? { now: Effect.sync(now) } : {}),
});

const reads = (cfg: Cluster): composeUtils.Reads => edge.sync(renderService.reads(cfg));

export const builder = {
  ...builderUtils,
  made: (cfg: Cluster): boolean => edge.sync(builderService.made(cfg)),
  env: (cfg: Cluster): Record<string, string> => edge.sync(builderService.env(cfg)),
  buildEnv: (cfg: Cluster): Record<string, string | undefined> => edge.sync(builderService.buildEnv(cfg)),
  ensure: (cfg: Cluster, plan: Plan): Promise<void> => edge.promise(builderService.ensure(cfg, plan)),
};

export const channels = {
  ...channelsUtils,
  stack: (cfg: Cluster, who: string) => channelsUtils.stack(cfg, reads(cfg), who),
  folder: (data: string, path: string, uid: number, gid: number, mode: number): void => {
    edge.sync(channelsService.folder(data, path, uid, gid, mode));
  },
  files: (cfg: Cluster, plan: Plan): Promise<void> => edge.promise(channelsService.files(cfg, plan)),
};

// the old `Api` class: its calls as promises over the service's
class LegacyApi {
  readonly service: CoolifyApi;
  readonly base: string;
  readonly tokenFile: string;
  readonly projectName: string;

  constructor(cfg: Cluster, fetcher?: coolifyUtils.Fetch) {
    this.service = coolifyService.api(cfg, fetcher);
    this.base = this.service.base;
    this.tokenFile = this.service.tokenFile;
    this.projectName = this.service.projectName;
  }

  token(): string {
    return edge.sync(this.service.token());
  }

  call(method: string, path: string, body?: unknown): Promise<unknown> {
    return edge.promise(this.service.call(method, path, body));
  }

  server(): Promise<string> {
    return edge.promise(this.service.server());
  }

  project(): Promise<string> {
    return edge.promise(this.service.project());
  }

  environment(project: string, name: string): Promise<void> {
    return edge.promise(this.service.environment(project, name));
  }
}

export const coolify = {
  ...coolifyUtils,
  Api: LegacyApi,
  stackUuid: (folder: string): string | null => edge.sync(coolifyService.stackUuid(folder)),
  deploy: (
    api: LegacyApi,
    cfg: Cluster,
    stack: string,
    kind: coolifyUtils.StackKind,
    key: string | null,
    folder: string,
    text: string,
  ): Promise<string> => edge.promise(coolifyService.deploy(api.service, cfg, stack, kind, key, folder, text)),
  wait: (
    api: LegacyApi,
    stack: string,
    deployment: string,
    timeoutS?: number,
    sleep?: Sleep,
    now?: () => number,
  ): Promise<void> =>
    edge.promise(StacksCoolifyService.make(clocked(sleep, now)).wait(api.service, stack, deployment, timeoutS)),
};
// oxlint-disable-next-line typescript/no-namespace -- the types the old `coolify` namespace held, beside the object
export declare namespace coolify {
  type Api = LegacyApi;
}

export interface LegacySettleOptions {
  timeoutS?: number;
  sleep?: Sleep;
  now?: () => number;
  onStuck?: (names: string[]) => Promise<void>;
}

export const deploy = {
  ...deployUtils,
  changedSinceDeploy: (cfg: Cluster, stack: string, text: string): boolean =>
    edge.sync(deployService.changedSinceDeploy(cfg, stack, text)),
  markDeployed: (cfg: Cluster, stack: string, text: string): void => {
    edge.sync(deployService.markDeployed(cfg, stack, text));
  },
  ensureNetworks: (cfg: Cluster, plan: Plan): Promise<void> => edge.promise(deployService.ensureNetworks(cfg, plan)),
  project: (cfg: Cluster, stack: string): string => edge.sync(deployService.project(cfg, stack)),
  containers: (cfg: Cluster, stack: string, service?: string, allStates = false): string[] =>
    edge.sync(deployService.containers(cfg, stack, service, allStates)),
  observing: <T>(fn: () => Promise<T>): Promise<T> => edge.promise(deployService.observing(Effect.promise(fn))),
  staleImages: (cfg: Cluster, stack: string): string[] => edge.sync(deployService.staleImages(cfg, stack)),
  askT3: <C extends Call>(cfg: Cluster, agent: AgentCfg, spec: C, input: Input<C>): Output<C> | string =>
    edge.sync(deployService.askT3(cfg, agent, spec, input)),
  agentBusy: (cfg: Cluster, agent: AgentCfg): boolean => edge.sync(deployService.agentBusy(cfg, agent)),
  whyDeploy: (cfg: Cluster, stack: string, text: string, force = false): deployUtils.Reason =>
    edge.sync(deployService.whyDeploy(cfg, stack, text, force)),
  deploy: (
    cfg: Cluster,
    stack: string,
    kind: coolifyUtils.StackKind,
    key: string | null,
    plan: Plan,
    force = false,
  ): Promise<boolean> => edge.promise(deployService.deploy(cfg, stack, kind, key, plan, force)),
  settle: (
    cfg: Cluster,
    stack: string,
    kind: coolifyUtils.StackKind,
    text: string,
    opts: LegacySettleOptions = {},
  ): Promise<void> => {
    const { onStuck } = opts;
    const settling: SettleOptions = {
      ...(opts.timeoutS === undefined ? {} : { timeoutS: opts.timeoutS }),
      ...(onStuck ? { onStuck: (names: string[]) => Effect.promise(() => onStuck(names)) } : {}),
    };
    return edge.promise(
      StacksDeployService.make(clocked(opts.sleep, opts.now), coolifyService, imagesService).settle(
        cfg,
        stack,
        kind,
        text,
        settling,
      ),
    );
  },
  forceRemove: (name: string): void => {
    edge.sync(deployService.forceRemove(name));
  },
  imageLag: (name: string): string => edge.sync(deployService.imageLag(name)),
  dockerError: (name: string): string => edge.sync(deployService.dockerError(name)),
  obtainImage: (image: string): string => edge.sync(deployService.obtainImage(image)),
  stackContainers: (cfg: Cluster, stack: string): deployUtils.ContainerRow[] =>
    edge.sync(deployService.stackContainers(cfg, stack)),
  coolifyState: (cfg: Cluster, stack: string): Promise<string> => edge.promise(deployService.coolifyState(cfg, stack)),
  coolifyStatus: (cfg: Cluster, stack: string): Promise<string> =>
    edge.promise(deployService.coolifyStatus(cfg, stack)),
  serviceNetworks: (
    cfg: Cluster,
    stack: string,
    service: string,
    sleep?: Sleep,
  ): Promise<[string, Record<string, unknown>][]> =>
    edge.promise(
      StacksDeployService.make(clocked(sleep), coolifyService, imagesService).serviceNetworks(cfg, stack, service),
    ),
  connect: (cfg: Cluster, plan: Plan): Promise<void> => edge.promise(deployService.connect(cfg, plan)),
  isolate: (cfg: Cluster, plan: Plan, agents?: AgentCfg[]): Promise<void> =>
    edge.promise(deployService.isolate(cfg, plan, agents)),
  stop: (cfg: Cluster, stack: string, plan: Plan): Promise<void> => edge.promise(deployService.stop(cfg, stack, plan)),
  revive: (cfg: Cluster, plan: Plan, only?: ReadonlySet<string>): Promise<void> =>
    edge.promise(deployService.revive(cfg, plan, only)),
  start: (cfg: Cluster, stack: string, plan: Plan): Promise<void> =>
    edge.promise(deployService.start(cfg, stack, plan)),
  remove: (cfg: Cluster, stack: string, plan: Plan): Promise<void> =>
    edge.promise(deployService.remove(cfg, stack, plan)),
  removeNetwork: (name: string, plan: Plan): Promise<void> => edge.promise(deployService.removeNetwork(name, plan)),
  disconnectAndRemove: (name: string, tries = 20, sleep?: Sleep): Promise<void> =>
    edge.promise(
      StacksDeployService.make(clocked(sleep), coolifyService, imagesService).disconnectAndRemove(name, tries),
    ),
  orphans: (cfg: Cluster): string[] => edge.sync(deployService.orphans(cfg)),
};
// oxlint-disable-next-line typescript/no-namespace -- the types the old `deploy` namespace held, beside the object
export declare namespace deploy {
  type ContainerRow = deployUtils.ContainerRow;
  type Reason = deployUtils.Reason;
}

export const health = {
  ...healthUtils,
  state: (cfg: Cluster, agent: AgentCfg): [healthUtils.AgentState, string] =>
    edge.sync(healthService.state(cfg, agent)),
  waitReady: (cfg: Cluster, timeoutS = healthUtils.READY_S, sleep?: Sleep, now?: () => number): Promise<void> =>
    edge.promise(
      StacksHealthService.make(clocked(sleep, now), Steps.make(false), deployService, renderService).waitReady(
        cfg,
        timeoutS,
      ),
    ),
  serviceState: (cfg: Cluster, stack: string, service: string): [string, string] =>
    edge.sync(healthService.serviceState(cfg, stack, service)),
  coreState: (cfg: Cluster, service: string): [string, string] => edge.sync(healthService.coreState(cfg, service)),
  coreChecks: (cfg: Cluster, c: healthUtils.Checks): void => {
    edge.sync(healthService.coreChecks(cfg, c));
  },
  checks: (cfg: Cluster, c: healthUtils.Checks): void => {
    edge.sync(healthService.checks(cfg, c));
  },
};
// oxlint-disable-next-line typescript/no-namespace -- the types the old `health` namespace held, beside the object
export declare namespace health {
  type Check = healthUtils.Check;
}

export const images = {
  ...imagesUtils,
  present: (image: string): boolean => edge.sync(imagesService.present(image)),
  bunVersion: (): string => edge.sync(imagesService.bunVersion()),
  valkeyVersion: (cfg: Cluster): string => edge.sync(imagesService.valkeyVersion(cfg)),
  builtFrom: (image: string): Record<string, string> | null => edge.sync(imagesService.builtFrom(image)),
  keepPrevious: (cfg: Cluster): Record<string, string> | null => edge.sync(imagesService.keepPrevious(cfg)),
  memberDirs: (repo: string, runs: readonly string[]): string[] => edge.sync(imagesService.memberDirs(repo, runs)),
  inputs: (name: imagesUtils.ImageName, repo?: string): string[] => edge.sync(imagesService.inputs(name, repo)),
  sourceKey: (name: imagesUtils.ImageName, args: readonly string[], repo?: string): string =>
    edge.sync(imagesService.sourceKey(name, args, repo)),
  ids: (cfg: Cluster): string[] => edge.sync(imagesService.ids(cfg)),
  agentCommands: (repo?: string): string[] => edge.sync(imagesService.agentCommands(repo)),
  absent: (cfg: Cluster, names?: imagesUtils.ImageName[]): imagesUtils.ImageName[] =>
    edge.sync(imagesService.absent(cfg, names)),
  stale: (cfg: Cluster, names?: imagesUtils.ImageName[]): imagesUtils.ImageName[] =>
    edge.sync(imagesService.stale(cfg, names)),
  buildValkey: (cfg: Cluster, plan: Plan): Promise<string> => edge.promise(imagesService.buildValkey(cfg, plan)),
  codeIndexVersion: (image: string): string | null => edge.sync(imagesService.codeIndexVersion(image)),
  codeIndexVersionAsync: (image: string): Promise<string | null> =>
    edge.promise(imagesService.codeIndexVersionAsync(image)),
  build: (
    cfg: Cluster,
    plan: Plan,
    names?: imagesUtils.ImageName[],
    force: boolean | 'stale' = false,
  ): Promise<imagesUtils.ImageName[]> => edge.promise(imagesService.build(cfg, plan, names, force)),
  pull: (cfg: Cluster, plan: Plan, names?: imagesUtils.ImageName[]): Promise<void> =>
    edge.promise(imagesService.pull(cfg, plan, names)),
  pullOne: (image: string, item: string, socket?: string): Promise<void> =>
    edge.promise(imagesService.pullOne(image, item, socket)),
  ensure: (cfg: Cluster, plan: Plan, force = false): Promise<void> =>
    edge.promise(imagesService.ensure(cfg, plan, force)),
};
// oxlint-disable-next-line typescript/no-namespace -- the types the old `images` namespace held, beside the object
export declare namespace images {
  type ImageName = imagesUtils.ImageName;
}
export const memberDirs = images.memberDirs;

export const pins = {
  ...pinsUtils,
  versions: (root?: string): pinsUtils.Versions => edge.sync(pinsService.versions(root)),
  rolledBack: (cfg: Cluster) => edge.sync(pinsService.rolledBack(cfg)),
  holdBack: (cfg: Cluster, key: string, version: string, previous: string, check: string, log: string): void => {
    edge.sync(pinsService.holdBack(cfg, key, version, previous, check, log));
  },
  pruneRolledBack: (cfg: Cluster): void => {
    edge.sync(pinsService.pruneRolledBack(cfg));
  },
  image: (cfg: Cluster, name: pinsUtils.PinnedImage): string => edge.sync(pinsService.image(cfg, name)),
  builds: (cfg: Cluster): Record<pinsUtils.BuildPin, string> => edge.sync(pinsService.builds(cfg)),
  pinOf: (ref: string): pinsUtils.PinnedImage | undefined => edge.sync(pinsService.pinOf(ref)),
};
// oxlint-disable-next-line typescript/no-namespace -- the types the old `pins` namespace held, beside the object
export declare namespace pins {
  type PinnedImage = pinsUtils.PinnedImage;
}
export const builds = pins.builds;
export const buildArgs = pinsUtils.buildArgs;
export const codeIndexVersion = pinsUtils.codeIndexVersion;
export const names = pinsUtils.names;

export const queueFolders = (cfg: Cluster, plan: Plan): Promise<void> =>
  edge.promise(queueFoldersService.queueFolders(cfg, plan));

export const queues = {
  ...queuesUtils,
  command: (socket: string, args: string[], timeoutS = 10, auth?: queuesUtils.Auth): Promise<string | number | null> =>
    edge.promise(queuesService.command(socket, args, timeoutS, auth)),
  snapshot: (socket: string, auth?: queuesUtils.Auth, waitS = 120, sleep?: Sleep): Promise<void> =>
    edge.promise(StacksQueuesService.make(clocked(sleep)).snapshot(socket, auth, waitS)),
  hostJobs: (socket?: string) => edge.promise(queuesService.hostJobs(socket)),
};
// oxlint-disable-next-line typescript/no-namespace -- the types the old `queues` namespace held, beside the object
export declare namespace queues {
  type Auth = queuesUtils.Auth;
}

export const release = {
  ...layoutUtils,
  layout: (dir: string): number => edge.sync(layoutService.layout(dir)),
  commandKey: (dir: string, name: string): string | null => edge.sync(layoutService.commandKey(dir, name)),
  mounted: (dir: string): boolean => edge.sync(layoutService.mounted(dir)),
  agentsMounted: (dir: string): boolean => edge.sync(layoutService.agentsMounted(dir)),
};
export const mounted = release.mounted;

export const render = {
  ...renderUtils,
  queue: (cfg: Cluster, name: string, uid: number, gid = uid, socketMode = '700') =>
    composeUtils.queue(cfg, reads(cfg), name, uid, gid, socketMode),
  kvmGid: (): number | null => edge.sync(renderService.kvmGid()),
  core: (cfg: Cluster) => edge.sync(renderService.core(cfg)),
  edgeService: (cfg: Cluster) => edge.sync(renderService.edgeService(cfg)),
  cloudflaredService: (cfg: Cluster) => edge.sync(renderService.cloudflaredService(cfg)),
  tinyauthService: (cfg: Cluster) => edge.sync(renderService.tinyauthService(cfg)),
  docket: (cfg: Cluster) => edge.sync(renderService.docket(cfg)),
  agent: (cfg: Cluster, a: AgentCfg) => edge.sync(renderService.agent(cfg, a)),
  files: (cfg: Cluster, a: AgentCfg) => edge.sync(renderService.files(cfg, a)),
  bark: (cfg: Cluster) => edge.sync(renderService.bark(cfg)),
  companion: (cfg: Cluster, comp: Parameters<typeof renderUtils.companion>[2]) =>
    edge.sync(renderService.companion(cfg, comp)),
  allFiles: (cfg: Cluster): Map<string, string> => edge.sync(renderService.allFiles(cfg)),
  writableMounts: (cfg: Cluster): string[] => edge.sync(renderService.writableMounts(cfg)),
  writeRendered: (cfg: Cluster, plan: Plan): Promise<string[]> => edge.promise(renderService.writeRendered(cfg, plan)),
};
export const DOCKET_STACK = renderUtils.DOCKET_STACK;
