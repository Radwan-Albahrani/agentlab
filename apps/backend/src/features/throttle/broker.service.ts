// The broker's round: for each agent's spool, learn the peaks of ended jobs, forget the stale, then admit the jobs that
// have room (or refuse them while the disk is full) and publish each agent's status.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ClusterJson } from '@agentlab/platform/cluster';
import { Cause, Context, Effect, Layer } from 'effect';
import { whyOf } from '@/core/errors.ts';
import { HostContext } from '@/core/host-context.ts';
import { ThrottleFactsService } from './facts.service.ts';
import { ThrottleLearnedService, type Ran } from './learned.service.ts';
import { listOf, type Learned } from './utils/learned.ts';
import { ThrottlePeaksService } from './peaks.service.ts';
import { ThrottleSpoolService } from './spool.service.ts';
import { homes } from './utils/homes.ts';
import { isLight, toAdmit, type MemoryUse, type ThrottleJob } from './utils/scheduler.ts';
import { CPU_PRESSURE_DEFAULT, IO_PRESSURE_DEFAULT, PEAK_MARGIN, STALE_MS } from './utils/settings.ts';
import * as spool from './utils/spool.ts';
import { DAEMON_TOOLS } from './utils/throttle-run.ts';

type Config = Pick<ClusterJson, 'agents' | 'limits' | 'storage'>;

const HOST_JOBS = ':host'; // no agent id: ids have no ':'

interface Broker {
  readonly tick: Effect.Effect<void, unknown>; // one round over every agent's spool
}

export class ThrottleBrokerService extends Context.Service<ThrottleBrokerService, Broker>()(
  'agentlab/throttle/ThrottleBrokerService',
) {
  static readonly make = Effect.gen(function* make() {
    const { cluster, log, paths } = yield* Effect.service(HostContext);
    // where the watcher asks for its build runs, which are no agent's
    const own = join(paths.throttle, 'builds');
    const peaks = yield* ThrottlePeaksService;
    const facts = yield* ThrottleFactsService;
    const spools = yield* ThrottleSpoolService;
    const programs = yield* ThrottleLearnedService;
    let lastStart = 0;

    const within = <T>(folders: ReadonlyMap<string, string>, agent: string, work: (dir: spool.SpoolDir) => T) => {
      const home = folders.get(agent);
      if (home !== undefined) return spools.inSpool(home, work);
      return Effect.sync(() => (agent === HOST_JOBS ? work(spools.plainDir(own)) : undefined));
    };

    // The host's own jobs: each asks for its memory limit, known from the start.
    const hostJobs = Effect.sync(() => {
      if (!existsSync(own)) return [];
      const dir = spools.plainDir(own);
      spool.prepare(dir);
      spool.finished(dir);
      const live: ThrottleJob[] = [];
      for (const job of spool.jobs(dir, HOST_JOBS)) {
        if (Date.now() - job.seen > STALE_MS) spool.forget(dir, job);
        else live.push({ ...job, known: true });
      }
      return live;
    });

    // One agent's spool: its settings kept, the peaks of ended jobs learned, its live jobs.
    const look = (agent: string, home: string, learned: Learned, ran: Ran[]) =>
      Effect.gen(function* looking() {
        const { ended, live } = yield* spools.inSpool(home, (dir) => {
          spool.prepare(dir);
          const finished = spool.finished(dir);
          const jobs: ThrottleJob[] = [];
          for (const job of spool.jobs(dir, agent)) {
            if (Date.now() - job.seen > STALE_MS) spool.forget(dir, job);
            else jobs.push(job);
          }
          return { ended: finished, live: jobs };
        });
        for (const { signature, peakMb, cores, ranMs } of ended) {
          // 0 counts too: a command gone before its first look
          if (peakMb !== undefined) {
            yield* peaks.record(signature, peakMb);
            ran.push({ agent, program: signature.split(' ')[0] ?? '', peakMb });
          }
          if (cores !== undefined) yield* peaks.recordCores(signature, cores);
          if (ranMs !== undefined) yield* peaks.recordTime(signature, ranMs);
        }
        for (const job of live) {
          job.estimateMb = yield* peaks.estimateMb(job.signature, job.tool);
          job.cores = yield* peaks.estimateCores(job.signature);
          job.known = DAEMON_TOOLS.has(job.tool) || (yield* peaks.known(job.signature));
          // a learned program's new command starts from what the program itself was seen to use
          const program = learned[agent]?.[job.tool];
          if (program && !job.known) job.estimateMb = Math.round(program.peakMb * PEAK_MARGIN);
          job.quick = yield* peaks.quick(job.signature);
          job.usualMs = yield* peaks.usualMs(job.signature);
        }
        return live;
      });

    const admit = (jobs: ThrottleJob[], folders: ReadonlyMap<string, string>, cfg: Config) =>
      Effect.gen(function* admitting() {
        const agents = new Map<string, MemoryUse | undefined>();
        const busy = new Map<string, number | undefined>();
        for (const agent of folders.keys()) {
          agents.set(agent, yield* facts.agent(agent, homes(cfg)));
          busy.set(agent, yield* facts.agentCores(agent, homes(cfg)));
        }
        agents.set(HOST_JOBS, [0, Number.MAX_SAFE_INTEGER]); // under no agent's limit: the pool's alone
        const admitted = toAdmit(
          jobs,
          yield* facts.pool,
          agents,
          { memory: yield* facts.memoryPressure, io: yield* facts.ioPressure, cpu: yield* facts.cpuPressure },
          {
            io: cfg.limits.throttle.io_psi_max || IO_PRESSURE_DEFAULT,
            cpu: cfg.limits.throttle.cpu_psi_max || CPU_PRESSURE_DEFAULT,
          },
          Date.now() - lastStart,
          Date.now(),
          busy,
        );
        for (const job of admitted) {
          yield* within(folders, job.agent, (dir) => {
            spool.admit(dir, job);
          });
          job.admitted = true;
          if (!isLight(job)) lastStart = Date.now(); // light jobs never hold back a heavy one
        }
      });

    const tick = Effect.gen(function* ticking() {
      const cfg = cluster();
      const folders = yield* spools.present(cfg);
      const jobs: ThrottleJob[] = [];
      const before = yield* programs.read;
      const ran: Ran[] = [];
      for (const [agent, home] of folders) {
        // one agent's broken spool mustn't stop the others
        const found = yield* look(agent, home, before, ran).pipe(
          Effect.catchCause((cause) =>
            Effect.sync((): ThrottleJob[] => {
              log.warn(`${agent}: spool skipped: ${whyOf(Cause.squash(cause))}`);
              folders.delete(agent);
              return [];
            }),
          ),
        );
        jobs.push(...found);
      }
      jobs.push(...(yield* hostJobs));
      const refused = jobs.some((j) => !j.admitted) ? yield* facts.refused(cfg) : new Map<string, string>();
      const held = jobs.filter((j) => !j.admitted && refused.has(j.agent));
      for (const job of held) {
        const home = folders.get(job.agent);
        if (home === undefined) continue;
        yield* spools.inSpool(home, (dir) => {
          spool.refuse(dir, job, refused.get(job.agent) ?? '');
        });
      }
      yield* admit(
        jobs.filter((j) => !held.includes(j)),
        folders,
        cfg,
      );
      // a list that can't be kept mustn't stop the queue
      const learned = yield* programs.round(yield* facts.scopes(homes(cfg)), ran, Date.now()).pipe(
        Effect.catch((e) =>
          Effect.sync((): Learned => {
            log.warn(`learned programs not kept: ${whyOf(e)}`);
            return before;
          }),
        ),
      );
      for (const agent of [...folders.keys(), ...(existsSync(own) ? [HOST_JOBS] : [])]) {
        yield* within(folders, agent, (dir) => {
          const mine = jobs.filter((j) => j.agent === agent);
          for (const job of mine) spool.hold(dir, job);
          spool.publishStatus(dir, mine);
          if (agent !== HOST_JOBS) spool.publishLearned(dir, listOf(learned, agent));
        });
      }
    });

    return { tick };
  });

  static readonly layer: Layer.Layer<
    ThrottleBrokerService,
    never,
    HostContext | ThrottlePeaksService | ThrottleFactsService | ThrottleSpoolService
  > = Layer.effect(this, this.make).pipe(Layer.provide(ThrottleLearnedService.layer));
}
