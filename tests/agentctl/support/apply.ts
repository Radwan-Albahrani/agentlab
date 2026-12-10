// The apply steps as promises, over a Util (the real one, or a test's own): for the tests of code that is not on Effect yet.
import { Util, type Plan, type UtilApi } from '#agentctl/src/core/util.ts';
import { edge } from '#agentctl/src/core/utils/edge.ts';
import type { AgentCfg, Cluster, CompanionCfg } from '#agentctl/src/core/config.ts';
import { ApplyFilesService } from '#agentctl/src/features/apply/files.service.ts';
import { ApplyHostService } from '#agentctl/src/features/apply/host.service.ts';
import { ApplyKeysService } from '#agentctl/src/features/apply/keys.service.ts';

export function applying(util: UtilApi = Util.make()) {
  const keys = ApplyKeysService.make(util);
  const files = ApplyFilesService.make(util, keys);
  const host = ApplyHostService.make(util);
  return {
    folders: (cfg: Cluster, plan: Plan) => edge.promise(files.folders(cfg, plan)),
    mountPoint: (home: string, rel: string) => edge.promise(files.mountPoint(home, rel)),
    volumeFolders: (cfg: Cluster, a: AgentCfg, plan: Plan) => edge.promise(files.volumeFolders(cfg, a, plan)),
    agentFiles: (cfg: Cluster, a: AgentCfg, plan: Plan) => edge.promise(files.agentFiles(cfg, a, plan)),
    coreFiles: (cfg: Cluster, plan: Plan) => edge.promise(files.coreFiles(cfg, plan)),
    tunnelTokenCopy: (cfg: Cluster, plan: Plan) => edge.promise(files.tunnelTokenCopy(cfg, plan)),
    seedCompanion: (cfg: Cluster, comp: CompanionCfg) => edge.promise(files.seedCompanion(cfg, comp)),
    companionFiles: (cfg: Cluster, comp: CompanionCfg, plan: Plan) =>
      edge.promise(files.companionFiles(cfg, comp, plan)),
    accountsKeys: (cfg: Cluster, plan: Plan) => edge.promise(keys.accountsKeys(cfg, plan)),
    approvalKeys: (cfg: Cluster, plan: Plan) => edge.promise(keys.approvalKeys(cfg, plan)),
    staleBridgeKeys: (cfg: Cluster, plan: Plan) => edge.promise(keys.staleBridgeKeys(cfg, plan)),
    bridgedSeeds: (cfg: Cluster, plan: Plan) => edge.promise(keys.bridgedSeeds(cfg, plan)),
    finishHttps: (cfg: Cluster, plan: Plan) => edge.promise(host.finishHttps(cfg, plan)),
  };
}

export const apply = applying();
