// Where each agent's spool is, for the broker: homes from cluster.json as it is now (new agents join without a restart).
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ClusterJson } from '@agentlab/platform/cluster';
import { SafeFolder } from '@agentlab/platform/files/safe';
import { SPOOL_DIR } from '@agentlab/platform/requests/spool';
import type { SpoolDir } from './spool.ts';

// {agent id: home}
export function homes(cfg: Pick<ClusterJson, 'agents'>): Map<string, string> {
  return new Map(cfg.agents.filter((a) => a.path).map((a) => [a.id, join(a.path, 'home')]));
}

export function present(cfg: Pick<ClusterJson, 'agents'>): Map<string, string> {
  return new Map([...homes(cfg)].filter(([, home]) => existsSync(home)));
}

// `work` on the agent's spool, opened through SafeFolder (the folder is the agent's) and closed after.
export function inSpool<T>(home: string, work: (dir: SpoolDir) => T): T {
  using folder = new SafeFolder(home, SPOOL_DIR, { create: true });
  return work(folder);
}
