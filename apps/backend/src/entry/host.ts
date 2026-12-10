// The host program, one per unit: `watch` (the sensing loops, the host queue's workers and the host API for the hub),
// `throttle` (the heavy-job broker), `scan` (the storage breakdown) and `budget` (the disk budget's measurement), each
// run in a unit of its own by the watcher, `janitor` and `deps-upgrade` (each
// chore's work, in a process its job starts, ending with its result line) and `janitor --dry` (what a cleanup would remove, for a person at the terminal or the hub's preview).
import type { ClusterJson } from '@agentlab/platform/cluster';
import { runMain } from '@agentlab/platform/io/main';
import type { Logger } from '@agentlab/platform/log';
import { connection, queueOf, recoverStalled, stopWorkers, workerOf } from '@agentlab/platform/queue';
import type { Worker } from 'bullmq';
import { Cause, Effect, Layer, type Scope } from 'effect';
import { app, bind } from '@/entry/host/api.ts';
import { CleanupService } from '@/features/cleanup/index.ts';
import { DepsService, SOURCES } from '@/features/deps/index.ts';
import { eventSink } from '@/features/events/index.ts';
import {
  CHORES,
  CONCURRENCY,
  enqueueOf,
  FAILED,
  handlers,
  HOST,
  JobsApplier,
  NETWORK,
  QUEUES,
  REQUESTS,
  RESULT,
  STEP,
  watch,
  type HostQueues as Queues,
} from '@/features/jobs/index.ts';
import { StorageApplier } from '@/features/storage/index.ts';
import { ThrottleService } from '@/features/throttle/index.ts';
import { hostRuntime, watchRuntime } from '@/entry/host/layers.ts';
import { migrate } from '@/core/migrate/host.ts';
import type { Enqueue, Host } from './host/context.ts';
import { Config, type ConfigApi } from '@/core/config.ts';
import { Http } from '@/core/http.ts';
import { Log } from '@/core/log.ts';
import { run } from '@/core/run.ts';
import {
  AGENTCTL,
  CLUSTER_PATH,
  CURRENT_RELEASE,
  dataFallback,
  HOST_VALKEY,
  pathsOf,
  QUEUE_SOCKET,
  SECRETS_MAP,
} from './host/settings.ts';
import { watchStore } from '@/core/watch-folder.ts';
import { join } from 'node:path';
import { errorText } from '@agentlab/platform/utils/text';

function hostOf(config: ConfigApi, log: Logger, enqueue: Enqueue): Host {
  const paths = pathsOf(config.cluster().data || dataFallback());
  return {
    paths,
    store: watchStore(paths.watch),
    events: eventSink(paths.watch),
    cluster: () => config.cluster(),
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

// The host of a program that needs no queue, once cluster.json is readable: a host service waits for it rather than
// crash-loops.
const hostWithoutQueue = Effect.gen(function* quietHost() {
  const [log, config] = [yield* Log, yield* Config];
  yield* config.ready;
  return hostOf(config, log, NO_QUEUE);
});

const mainWatch = Effect.gen(function* watching() {
  const [log, config] = [yield* Log, yield* Config];
  yield* config.ready;
  const conn = connection(QUEUE_SOCKET);
  const queues: Queues = {
    [HOST]: queueOf(HOST, conn),
    [REQUESTS]: queueOf(REQUESTS, conn),
    [CHORES]: queueOf(CHORES, conn),
    [NETWORK]: queueOf(NETWORK, conn),
  };
  const enqueue = enqueueOf(queues);
  const host = hostOf(config, log, enqueue);
  const ran = yield* migrate({ host, hostQueue: queues[HOST], request: enqueue.request });
  if (ran.length) log.info(`carried over from the Python watcher: ${ran.join(', ')}`);
  const services = watchRuntime(host, queues);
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
    const ids = yield* Effect.promise(() => recoverStalled(q)); // each re-attaches to its agentctl run, or runs again
    if (ids.length) log.info(`stopped by a restart, back in line: ${ids.join(', ')}`);
  }
  let scheduled = '';
  const onCheck = async (): Promise<void> => {
    const key = scheduleKey(host.cluster());
    if (key === scheduled) return;
    await services.runPromise(Effect.flatMap(Effect.service(JobsApplier), (j) => j.sync));
    scheduled = key;
  };
  const server = app(host, queues, services);
  const stop = new AbortController();
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      stop.abort();
      // a job's agentctl runs on in its own unit: its job goes back in line and the next start re-attaches to it
      await stopWorkers(workers);
      await server.close();
      await services.dispose();
    }),
  );
  yield* bind(host, server);
  log.info(`watching; host API on ${host.paths.socket}`);
  yield* Effect.promise(() => watch(host, Object.values(queues), services, enqueue.request, onCheck, stop.signal));
});

const mainThrottle = Effect.gen(function* throttling() {
  const host = yield* hostWithoutQueue;
  const services = hostRuntime(host);
  const stop = new AbortController();
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      stop.abort();
    }),
  );
  yield* Effect.promise(() =>
    services.runPromise(Effect.flatMap(Effect.service(ThrottleService), (t) => t.serve(stop.signal))),
  );
});

const stdoutLine = (text: string): void => {
  process.stdout.write(`${text}\n`);
};

// One unit's program on its own log (named after it) and its Http, Config and Scope.
const inUnit = <A, E>(name: string, work: Effect.Effect<A, E, Log | Config | Http | Scope.Scope>, quiet = false) => {
  const log = Log.layer(name, { quietInTerminal: quiet });
  const services = Layer.mergeAll(log, Http.layer, Config.layer(CLUSTER_PATH).pipe(Layer.provide(log)));
  return Effect.scoped(work).pipe(Effect.provide(services));
};

const usage = Effect.sync(() => {
  process.stderr.write(
    'usage: host watch | throttle | scan | budget | janitor [--dry] [--why <reason>] | deps-upgrade\n',
  );
  return 2;
});

// What each command does, as the exit code it ends with.
function main(argv: string[]): Effect.Effect<number, unknown> {
  const [command, ...rest] = argv;
  switch (command) {
    case 'watch':
      return inUnit('host-watch', mainWatch).pipe(Effect.as(0));
    case 'throttle':
      return inUnit('host-throttle', mainThrottle).pipe(Effect.as(0));
    case 'scan':
      return inUnit(
        'host-scan',
        Effect.gen(function* scanning() {
          const services = hostRuntime(yield* hostWithoutQueue);
          yield* Effect.promise(() =>
            services.runPromise(Effect.flatMap(Effect.service(StorageApplier), (s) => s.scan)),
          );
        }),
        true,
      ).pipe(Effect.as(0));
    case 'budget':
      return inUnit(
        'host-budget',
        Effect.gen(function* budgeting() {
          const services = hostRuntime(yield* hostWithoutQueue);
          yield* Effect.promise(() =>
            services.runPromise(Effect.flatMap(Effect.service(StorageApplier), (s) => s.budget)),
          );
        }),
        true,
      ).pipe(Effect.as(0));
    case 'janitor': {
      const dry = rest[0] === '--dry';
      const [flag, why, ...extra] = dry ? rest.slice(1) : rest;
      if (extra.length || (flag !== undefined && (flag !== '--why' || !why))) return usage;
      return inUnit(
        'host-janitor',
        Effect.gen(function* cleaning() {
          const services = hostRuntime(yield* hostWithoutQueue);
          const done = yield* Effect.promise(() =>
            services.runPromise(
              Effect.flatMap(Effect.service(CleanupService), (c) =>
                c.run(dry, why, (text) => {
                  stdoutLine(`${STEP}${text}`);
                }),
              ),
            ),
          );
          stdoutLine(done.report.join('\n'));
          stdoutLine(`${RESULT}${JSON.stringify({ report: done.report, freed: done.freed })}`);
        }),
        true,
      ).pipe(Effect.as(0));
    }
    case 'deps-upgrade': {
      if (rest.length) return usage;
      return inUnit(
        'host-deps',
        Effect.gen(function* upgrading() {
          const host = yield* hostWithoutQueue;
          const env = {
            release: CURRENT_RELEASE,
            dir: join(host.paths.state, 'deps'),
            sources: SOURCES,
            bun: process.execPath,
            valkey: HOST_VALKEY,
            step: (text: string): void => {
              stdoutLine(`${STEP}${text}`);
            },
          };
          const advanced = yield* Effect.promise(() =>
            hostRuntime(host).runPromise(Effect.flatMap(Effect.service(DepsService), (d) => d.upgrade(env))),
          );
          stdoutLine(`${RESULT}${JSON.stringify(advanced)}`);
        }),
        true,
      ).pipe(Effect.as(0));
    }
    case undefined:
    default:
      return usage;
  }
}

if (import.meta.main) {
  runMain(
    main(process.argv.slice(2)).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
        // a chore's job reads why from this line (jobs/worker.ts), never from Bun's crash report
        const error = Cause.squash(cause);
        process.stderr.write(`${FAILED}${errorText(error).replaceAll('\n', ' ')}\n`);
        if (error instanceof Error && error.stack) process.stderr.write(`${error.stack}\n`);
        return Effect.succeed(1);
      }),
      Effect.flatMap((code) => (code === 0 ? Effect.void : Effect.sync(() => process.exit(code)))),
    ),
  );
}
