// The host agent: T3 Code with Claude Code and Codex as root on the host, for admins. The services (apply's step, the
// setup and pairing commands, the doctor's checks) do its work; what it is made of is in utils/hostagent.ts.
import type { Call, Input, Output } from '@agentlab/core';
import { Effect, Layer } from 'effect';
import type { Cluster, HostAgentProject } from '@/core/config.ts';
import * as core from '@/core/util.ts';
import { Failed, Util, type Plan, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import { edge } from '@/core/utils/edge.ts';
import { Verified } from '@/core/verified.ts';
import { StacksBuilderService, StacksPinsService, StacksRenderService, type Checks } from '@/features/stacks/index.ts';
import { HostAgentAccountsService } from './accounts.service.ts';
import { HostAgentChecksService } from './checks.service.ts';
import { HostAgentCodeIndexService } from './codeindex.service.ts';
import { HostAgentEnsureService } from './ensure.service.ts';
import { HostAgentEnvironmentService } from './environment.service.ts';
import { HostAgentFilesService } from './files.service.ts';
import { HostAgentProbeService, type HostAgentHost } from './probe.service.ts';
import { HostAgentSettingsService } from './settings.service.ts';
import { HostAgentStateService } from './state.service.ts';
import * as hostagentUtils from './utils/hostagent.ts';

export { HostAgentCallError } from './errors.ts';
export {
  HostAgentAccountsService,
  HostAgentChecksService,
  HostAgentCodeIndexService,
  HostAgentEnsureService,
  HostAgentEnvironmentService,
  HostAgentFilesService,
  HostAgentProbeService,
  HostAgentSettingsService,
  HostAgentStateService,
  type HostAgentHost,
};
export type { HostAgentAccounts } from './accounts.service.ts';
export type { HostAgentChecks } from './checks.service.ts';
export type { HostAgentCodeIndex } from './codeindex.service.ts';
export type { HostAgentEnsure } from './ensure.service.ts';
export type { HostAgentEnvironment } from './environment.service.ts';
export type { HostAgentFiles } from './files.service.ts';
export type { HostAgentProbe } from './probe.service.ts';
export type { HostAgentSettings } from './settings.service.ts';
export type { HostAgentState } from './state.service.ts';
export { folder } from './utils/hostagent.ts';

// the services of the feature (left to provide: Util, Verified, the stacks' pins, builder and render)
const probe = HostAgentProbeService.layer.pipe(Layer.provideMerge(HostAgentAccountsService.layer));
const base = Layer.mergeAll(
  HostAgentEnvironmentService.layer,
  HostAgentStateService.layer,
  HostAgentFilesService.layer,
).pipe(Layer.provideMerge(probe));
const tools = Layer.mergeAll(
  HostAgentSettingsService.layer,
  HostAgentCodeIndexService.layer,
  HostAgentChecksService.layer,
).pipe(Layer.provideMerge(base));
export const HostAgentLayer = HostAgentEnsureService.layer.pipe(Layer.provideMerge(tools));

// for the code that is not on Effect yet (deleted with its last caller): the services over the live core, as the
// namespace it called before. Commands and the root check go through core/util.ts's functions, so what a caller spies on
// there takes effect; `host` is what a caller may replace.
const util: UtilApi = {
  ...Util.make(),
  run: (cmd, opts) =>
    Effect.try({ try: () => core.run(cmd, opts), catch: (error) => error as Failed | TimeoutExpired }),
  exists: (path) => Effect.sync(() => core.exists(path)),
  isRoot: Effect.sync(() => core.isRoot()),
  needRoot: (what) =>
    Effect.suspend(() =>
      core.isRoot() ? Effect.void : Effect.fail(new Failed(`${what} needs root: run it with sudo`)),
    ),
};
const pins = StacksPinsService.make(util);
const accounts = HostAgentAccountsService.make(util);
const liveHost = HostAgentProbeService.host(util, accounts, pins);

const dispatch: HostAgentHost = {
  paths: Effect.sync(() => ({
    unit: host.unitPath,
    dropIn: host.dropInPath,
    codexRequirements: host.codexRequirements,
    codeIndexCache: host.codeIndexCache,
  })),
  active: Effect.sync(() => host.active()),
  cgroup: Effect.sync(() => host.cgroup()),
  insideUnit: Effect.sync(() => host.insideUnit()),
  accountsStale: (cfg) => Effect.sync(() => host.accountsStale(cfg)),
  projects: (cfg) => Effect.sync(() => host.projects(cfg)),
  installCodeIndex: (cfg, dir) => Effect.sync(() => host.installCodeIndex(cfg, dir)),
  codeIndexVersion: (bin) => Effect.sync(() => host.codeIndexVersion(bin)),
  codeIndexCacheRefused: (bin, env) => Effect.sync(() => host.codeIndexCacheRefused(bin, env)),
  dockerMounts: Effect.sync(() => host.dockerMounts()),
  addProject: (cfg, project) =>
    Effect.tryPromise({
      try: () => host.addProject(cfg, project),
      catch: (error) => (error instanceof Failed ? error : new Failed(error instanceof Error ? error.message : '')),
    }),
};

const probeService = HostAgentProbeService.make(util, accounts, pins, dispatch);
const environment = HostAgentEnvironmentService.make(probeService, StacksBuilderService.make(util));
const state = HostAgentStateService.make(util, probeService, StacksRenderService.make(util, pins));
const files = HostAgentFilesService.make(util, probeService);
const settings = HostAgentSettingsService.make(util, probeService, files);
const codeIndex = HostAgentCodeIndexService.make(util, probeService, environment, pins);
const checks = HostAgentChecksService.make(util, probeService, state);
const ensureService = HostAgentEnsureService.make(
  util,
  Verified.make(util),
  probeService,
  files,
  settings,
  codeIndex,
  state,
  environment,
  pins,
);

// what the host agent is asked of the machine, and the files it is made of: a caller may replace any of them
const host = {
  unitPath: hostagentUtils.UNIT_PATH,
  dropInPath: hostagentUtils.DROP_IN_PATH,
  codexRequirements: hostagentUtils.CODEX_REQUIREMENTS,
  codeIndexCache: hostagentUtils.CODE_INDEX_CACHE,
  active: (): boolean => edge.sync(liveHost.active),
  cgroup: (): string => edge.sync(liveHost.cgroup),
  insideUnit: (): boolean => edge.sync(liveHost.insideUnit),
  accountsStale: (cfg: Cluster): boolean => edge.sync(liveHost.accountsStale(cfg)),
  projects: (cfg: Cluster): hostagentUtils.LiveProject[] => edge.sync(liveHost.projects(cfg)),
  installCodeIndex: (cfg: Cluster, dir: string): string => edge.sync(liveHost.installCodeIndex(cfg, dir)),
  codeIndexVersion: (bin: string): string | null => edge.sync(liveHost.codeIndexVersion(bin)),
  codeIndexCacheRefused: (bin: string, env: Record<string, string>): string =>
    edge.sync(liveHost.codeIndexCacheRefused(bin, env)),
  dockerMounts: (): string[] => edge.sync(liveHost.dockerMounts),
  addProject: (cfg: Cluster, project: HostAgentProject): Promise<void> =>
    edge.promise(liveHost.addProject(cfg, project)),
};

export const diff = (path: string, text: string): string => edge.sync(files.diff(path, text));

export const hostagent = {
  ...hostagentUtils,
  host,
  environment: (cfg: Cluster): Record<string, string> => edge.sync(environment.environment(cfg)),
  supervisord: (cfg: Cluster): string => edge.sync(environment.supervisord(cfg)),
  foreignOwner: (dir: string, uid = 0): { path: string; uid: number } | null =>
    edge.sync(probeService.foreignOwner(dir, uid)),
  codeIndexCacheProblem: (cache: string, out: string): string =>
    hostagentUtils.codeIndexCacheProblem(cache, out, edge.sync(probeService.foreignOwner(cache))),
  askAccounts: <C extends Call>(cfg: Cluster, spec: C, input: Input<C>, timeoutS = 60): Output<C> =>
    edge.sync(accounts.ask(cfg, spec, input, timeoutS)),
  missingTools: (home: string): string[] => edge.sync(state.missingTools(home)),
  signedIn: (home: string): Record<string, boolean> => edge.sync(state.signedIn(home)),
  codexOff: (home: string): boolean => edge.sync(state.codexOff(home)),
  readApplied: (cfg: Cluster): hostagentUtils.Applied => edge.sync(state.readApplied(cfg)),
  containerWritable: (cfg: Cluster): string[] => edge.sync(state.containerWritable(cfg)),
  unsafePaths: (cfg: Cluster, writable: string[]): [string, string][] => edge.sync(state.unsafePaths(cfg, writable)),
  insideWritable: (path: string, writable: string[]): string =>
    hostagentUtils.insideWritable(path, writable, (p) => edge.sync(probeService.realpath(p))),
  codexRequirements: (current: string | undefined, hook: string): string | undefined =>
    edge.sync(settings.codexRequirements(current, hook)),
  diff,
  settledKey: (cfg: Cluster): string => edge.sync(ensureService.settledKey(cfg)),
  settle: (cfg: Cluster, plan: Plan, movingIntoPool: boolean): Promise<void> =>
    edge.promise(ensureService.settle(cfg, plan, movingIntoPool)),
  ensure: (cfg: Cluster, plan: Plan, start = true, movingIntoPool = false): Promise<void> =>
    edge.promise(ensureService.ensure(cfg, plan, start, movingIntoPool)),
  setup: (cfg: Cluster, opts: hostagentUtils.SetupOptions): Promise<{ root: string; changes: number }> =>
    edge.promise(ensureService.setup(cfg, opts)),
  pair: (cfg: Cluster, label: string): Promise<{ url: string; expires: string }> =>
    edge.promise(accounts.pair(cfg, label)),
  collect: (cfg: Cluster): hostagentUtils.HostAgentStatus => edge.sync(state.collect(cfg)),
  checks: (cfg: Cluster, c: Checks): void => {
    edge.sync(checks.checks(cfg, c));
  },
};
// oxlint-disable-next-line typescript/no-namespace -- the types the old `hostagent` namespace held, beside the object
export declare namespace hostagent {
  type HostAgentStatus = hostagentUtils.HostAgentStatus;
  type LiveProject = hostagentUtils.LiveProject;
  type Applied = hostagentUtils.Applied;
  type Merged = hostagentUtils.Merged;
  type SetupOptions = hostagentUtils.SetupOptions;
}
