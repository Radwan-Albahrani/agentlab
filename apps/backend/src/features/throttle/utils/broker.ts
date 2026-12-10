// The host broker that admits agents' heavy jobs (installs, builds, tests) once their agent and the shared pool have
// room. A live admission service, not background work: a waiting shim hears back within half a second.
import type { ClusterJson } from '@agentlab/platform/cluster';
import type { Logger } from '@agentlab/platform/log';
import type { Run } from '@/utils/run.ts';
import { WatchFolder } from '@/utils/watch-folder.ts';
import { heavyRefusals } from '@/features/storage/index.ts';
import type { Peaks } from '@/features/throttle/repository.ts';
import * as facts from './facts.ts';
import { homes, inSpool, present } from './homes.ts';
import { toAdmit, type MemoryUse, type ThrottleJob } from './scheduler.ts';
import { IO_PRESSURE_DEFAULT, POLL_MS, STALE_S } from './settings.ts';
import * as spool from './spool.ts';

export interface Facts {
  pool(): MemoryUse;
  agent(agent: string, homes: ReadonlyMap<string, string>): Promise<MemoryUse | undefined>;
  memoryPressure(): number;
  ioPressure(): number;
  refused(cluster: Pick<ClusterJson, 'agents' | 'storage'>): Map<string, string>; // by agent, why its heavy jobs may not start (the disk is full)
}

// `watch`: the watcher's folder, whose usage.json has the disk budget and the agents' shares as last measured.
export function liveFacts(run: Run, watch: string): Facts {
  const scopes = new facts.Scopes(run);
  const store = new WatchFolder(watch);
  return {
    pool: facts.poolMb,
    agent: (agent, homes) => scopes.agentMb(agent, homes),
    memoryPressure: () => facts.pressure('memory'),
    ioPressure: () => facts.pressure('io'),
    refused: (cluster) => heavyRefusals(store, cluster, 'This build or test run'),
  };
}

export class Broker {
  private readonly peaks: Peaks;
  private lastStart = 0;
  private readonly cluster: () => Pick<ClusterJson, 'agents' | 'limits' | 'storage'>;
  private readonly facts: Facts;
  private readonly log: Logger;

  constructor(
    cluster: () => Pick<ClusterJson, 'agents' | 'limits' | 'storage'>,
    peaks: Peaks,
    facts: Facts,
    log: Logger,
  ) {
    this.cluster = cluster;
    this.peaks = peaks;
    this.facts = facts;
    this.log = log;
  }

  async tick(): Promise<void> {
    const cfg = this.cluster();
    const folders = present(cfg);
    const jobs: ThrottleJob[] = [];
    for (const [agent, home] of folders) {
      try {
        jobs.push(...inSpool(home, (dir) => this.look(agent, dir)));
      } catch (error) {
        // one agent's broken spool mustn't stop the others
        this.log.warn(`${agent}: spool skipped: ${(error as Error).name}: ${(error as Error).message}`);
        folders.delete(agent);
      }
    }
    const refused = jobs.some((j) => !j.admitted) ? this.facts.refused(cfg) : new Map<string, string>();
    const held = jobs.filter((j) => !j.admitted && refused.has(j.agent));
    for (const job of held) {
      const home = folders.get(job.agent);
      if (home === undefined) continue;
      inSpool(home, (dir) => {
        spool.refuse(dir, job, refused.get(job.agent) ?? '');
      });
    }
    await this.admit(
      jobs.filter((j) => !held.includes(j)),
      folders,
      cfg,
    );
    for (const [agent, home] of folders) {
      inSpool(home, (dir) => {
        spool.publishStatus(
          dir,
          jobs.filter((j) => j.agent === agent),
        );
      });
    }
  }

  private async admit(
    jobs: ThrottleJob[],
    folders: ReadonlyMap<string, string>,
    cfg: Pick<ClusterJson, 'agents' | 'limits' | 'storage'>,
  ): Promise<void> {
    const agents = new Map<string, MemoryUse | undefined>();
    for (const agent of folders.keys()) agents.set(agent, await this.facts.agent(agent, homes(cfg)));
    const ioMax = cfg.limits.throttle.io_psi_max || IO_PRESSURE_DEFAULT;
    const admitted = toAdmit(
      jobs,
      this.facts.pool(),
      agents,
      this.facts.memoryPressure(),
      this.facts.ioPressure(),
      ioMax,
      Date.now() / 1000 - this.lastStart,
    );
    for (const job of admitted) {
      const home = folders.get(job.agent);
      if (home === undefined) continue;
      inSpool(home, (dir) => {
        spool.admit(dir, job);
      });
      job.admitted = true;
      this.lastStart = Date.now() / 1000;
    }
  }

  // One agent's spool: its settings kept, the peaks of ended jobs learned, its live jobs.
  private look(agent: string, dir: spool.SpoolDir): ThrottleJob[] {
    spool.prepare(dir);
    for (const [signature, peak] of spool.finished(dir)) if (peak) this.peaks.record(signature, peak);
    const out: ThrottleJob[] = [];
    for (const job of spool.jobs(dir, agent)) {
      if (Date.now() / 1000 - job.seen > STALE_S) {
        spool.forget(dir, job);
        continue;
      }
      job.estimateMb = this.peaks.estimateMb(job.signature, job.tool);
      job.known = this.peaks.known(job.signature);
      out.push(job);
    }
    return out;
  }
}

export async function serveBroker(broker: Broker, log: Logger, stop: AbortSignal): Promise<void> {
  while (!stop.aborted) {
    try {
      await broker.tick();
    } catch (error) {
      log.error(`tick failed: ${(error as Error).name}: ${(error as Error).message}`); // keep serving
    }
    await Bun.sleep(POLL_MS);
  }
}
