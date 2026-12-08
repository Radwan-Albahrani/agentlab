// The host program, one per unit: `watch` (the sensing loops, the host queue's workers and the host API for the hub),
// `throttle` (the heavy-job broker), `mount-storage` (boot-time disk mounts), `scan` (the storage breakdown) and `budget`
// (the disk budget's measurement), each run in a unit of its own by the watcher, `janitor` and `deps-upgrade` (each
// chore's work, in a process its job starts, ending with its result line) and `janitor --dry` (what a cleanup would remove, for a person at the terminal or the hub's preview).
import { ClusterFile, type ClusterJson } from '@agentlab/platform/cluster';
import { connection, queueOf, recoverStalled, stopWorkers, workerOf } from '@agentlab/platform/queue';
import { logger, type Logger } from '@agentlab/platform/log';
import type { Worker } from 'bullmq';
import { app, listen } from './api/server.ts';
import type { Enqueue, Host } from './context.ts';
import { depsUpgrade } from './deps/upgrade.ts';
import { CHORES, CONCURRENCY, HOST, NETWORK, QUEUES, REQUESTS } from './jobs/defs.ts';
import { enqueueOf, type Queues } from './jobs/enqueue.ts';
import { syncSchedules } from './jobs/schedules.ts';
import { FAILED, handlers, RESULT, STEP } from './jobs/worker.ts';
import { janitor } from './janitor/janitor.ts';
import { migrate } from './migrate.ts';
import { mountStorage } from './mount-storage.ts';
import { run } from './run.ts';
import { SOURCES } from './deps/sources.ts';
import {
  AGENTCTL,
  CLUSTER_PATH,
  CURRENT_RELEASE,
  dataFallback,
  HOST_VALKEY,
  pathsOf,
  QUEUE_SOCKET,
  SECRETS_MAP,
} from './settings.ts';
import { Store } from './store.ts';
import { Broker, liveFacts, serveBroker } from './throttle/broker.ts';
import { watch } from './watch/loop.ts';
import { measureBudget, scan } from './watch/storage.ts';
import { join } from 'node:path';

// cluster.json once it is readable: a host service waits for it rather than crash-looping.
async function clusterOf(log: Logger): Promise<ClusterFile> {
  const file = new ClusterFile(CLUSTER_PATH, (why) => {
    log.warn(why);
  });
  for (;;) {
    try {
      file.get();
      return file;
    } catch {
      await Bun.sleep(5000);
    }
  }
}

function hostOf(file: ClusterFile, log: Logger, enqueue: Enqueue): Host {
  const paths = pathsOf(file.get().data || dataFallback());
  return {
    paths,
    store: new Store(paths.watch),
    cluster: () => file.get(),
    run,
    log,
    agentctl: AGENTCTL,
    secretsMap: SECRETS_MAP,
    enqueue,
  };
}

// Work that needs no queue (scan, janitor --dry) refuses to add any.
const NO_QUEUE: Enqueue = {
  manage: () => Promise.reject(new Error('no queue here')),
  convert: () => Promise.reject(new Error('no queue here')),
  janitor: () => Promise.reject(new Error('no queue here')),
  joinNetworks: () => Promise.reject(new Error('no queue here')),
};

// The parts of the cluster the schedules follow.
const scheduleKey = (cfg: ClusterJson): string => JSON.stringify([cfg.timezone, cfg.backups, cfg.updates]);

async function mainWatch(log: Logger): Promise<void> {
  const file = await clusterOf(log);
  const conn = connection(QUEUE_SOCKET);
  const queues: Queues = {
    [HOST]: queueOf(HOST, conn),
    [REQUESTS]: queueOf(REQUESTS, conn),
    [CHORES]: queueOf(CHORES, conn),
    [NETWORK]: queueOf(NETWORK, conn),
  };
  const enqueue = enqueueOf(queues);
  const host = hostOf(file, log, enqueue);
  const ran = await migrate({ host, hostQueue: queues[HOST], request: enqueue.request });
  if (ran.length) log.info(`carried over from the Python watcher: ${ran.join(', ')}`);
  const all = handlers(host, {});
  const workers: Worker[] = QUEUES.map((name) =>
    workerOf(
      name,
      all.filter((h) => h.def.queue === name),
      conn,
      { concurrency: CONCURRENCY[name] },
    ),
  );
  for (const w of workers) {
    w.on('failed', (job, error) => {
      log.error(`${w.name} ${job?.name ?? '?'} ${job?.id ?? ''} failed: ${error.message}`);
    });
  }
  for (const q of Object.values(queues)) {
    const ids = await recoverStalled(q); // each re-attaches to its agentctl run, or runs again
    if (ids.length) log.info(`stopped by a restart, back in line: ${ids.join(', ')}`);
  }
  let scheduled = '';
  const onCheck = async (): Promise<void> => {
    const key = scheduleKey(host.cluster());
    if (key === scheduled) return;
    await syncSchedules(queues, host.cluster());
    scheduled = key;
  };
  const server = app(host, queues);
  await listen(host, server);
  const stop = new AbortController();
  const shutdown = (): void => {
    stop.abort();
    // a job's agentctl runs on in its own unit: its job goes back in line and the next start re-attaches to it
    void stopWorkers(workers).finally(() => {
      void server.close();
      process.exit(0);
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  log.info(`watching; host API on ${host.paths.socket}`);
  await watch(host, Object.values(queues), enqueue.request, onCheck, stop.signal);
}

async function mainThrottle(log: Logger): Promise<void> {
  const file = await clusterOf(log);
  const paths = pathsOf(file.get().data || dataFallback());
  const broker = new Broker(() => file.get(), paths.throttle, liveFacts(run, paths.watch), log);
  const stop = new AbortController();
  process.on('SIGTERM', () => {
    stop.abort();
  });
  await serveBroker(broker, log, stop.signal);
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case 'watch':
      await mainWatch(logger('host-watch'));
      return 0;
    case 'throttle':
      await mainThrottle(logger('host-throttle'));
      return 0;
    case 'mount-storage':
      return mountStorage(
        CLUSTER_PATH,
        run,
        (l) => process.stdout.write(`${l}\n`),
        (l) => process.stderr.write(`${l}\n`),
      );
    case 'scan': {
      const log = logger('host-scan');
      await scan(hostOf(await clusterOf(log), log, NO_QUEUE));
      return 0;
    }
    case 'budget': {
      const log = logger('host-budget');
      measureBudget(hostOf(await clusterOf(log), log, NO_QUEUE));
      return 0;
    }
    case 'janitor': {
      const dry = rest[0] === '--dry';
      const [flag, why, ...extra] = dry ? rest.slice(1) : rest;
      if (extra.length || (flag !== undefined && (flag !== '--why' || !why))) break;
      const log = logger('host-janitor');
      const step = (text: string): void => {
        process.stdout.write(`${STEP}${text}\n`);
      };
      const done = await janitor(hostOf(await clusterOf(log), log, NO_QUEUE), dry, undefined, why, step);
      process.stdout.write(`${done.report.join('\n')}\n`);
      process.stdout.write(`${RESULT}${JSON.stringify({ report: done.report, freed: done.freed })}\n`);
      return 0;
    }
    case 'deps-upgrade': {
      if (rest.length) break;
      const log = logger('host-deps');
      const host = hostOf(await clusterOf(log), log, NO_QUEUE);
      const env = {
        release: CURRENT_RELEASE,
        dir: join(host.paths.state, 'deps'),
        sources: SOURCES,
        bun: process.execPath,
        valkey: HOST_VALKEY,
        step: (text: string): void => {
          process.stdout.write(`${STEP}${text}\n`);
        },
      };
      process.stdout.write(`${RESULT}${JSON.stringify(await depsUpgrade(host, env))}\n`);
      return 0;
    }
    case undefined:
    default:
      break;
  }
  process.stderr.write(
    'usage: host watch | throttle | mount-storage | scan | budget | janitor [--dry] [--why <reason>] | deps-upgrade\n',
  );
  return 2;
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2)).catch((error: unknown) => {
    // a chore's job reads why from this line (jobs/worker.ts), never from Bun's crash report
    process.stderr.write(
      `${FAILED}${(error instanceof Error ? error.message : String(error)).replaceAll('\n', ' ')}\n`,
    );
    if (error instanceof Error && error.stack) process.stderr.write(`${error.stack}\n`);
    return 1;
  });
  process.exit(code);
}
