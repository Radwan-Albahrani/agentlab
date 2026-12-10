// The Docket service: its database and changes feed, its queue and worker, its links to the agents, and its HTTP app
// for the hub.
import { ChangesFeed } from '@agentlab/platform/changes';
import { ClusterFile } from '@agentlab/platform/cluster';
import { connection, recoverStalled, stopWorkers } from '@agentlab/platform/queue';
import { runMain } from '@agentlab/platform/io/main';
import { every } from '@agentlab/platform/io/time';
import { fromHost, keyBytes } from '@agentlab/platform/auth';
import { Effect, Fiber, Layer, ManagedRuntime } from 'effect';
import { readFileSync } from 'node:fs';
import { Http } from '@/core/http.ts';
import { Log } from '@/core/log.ts';
import { buildApp, workers } from '@/entry/docket/app.ts';
import { openDb } from './docket/db.ts';
import { orphans } from '@/core/database.ts';
import { readEnv, trustOf } from './docket/env.ts';
import { FileStore } from '@/features/files/index.ts';
import { bullJobs, docketQueue, promoteFor, startWorker } from './docket/queue.ts';
import { AgentLinks } from '@/features/agent-link/index.ts';
import { sdkLinear } from '@/features/linear/index.ts';
import { contextOf, featuresOf, mcpOf, viewsOf } from '@/entry/docket/services.ts';
import { followRuns, scheduleQueued } from '@/features/runs/index.ts';

const CLUSTER_CHECK_MS = 5000; // a new or removed agent is dialled or dropped this soon

function gateKey(path: string): Uint8Array | undefined {
  try {
    const bytes = keyBytes(readFileSync(path, 'utf8'));
    return bytes.length ? bytes : undefined;
  } catch {
    return undefined;
  }
}

const program = Effect.gen(function* docketProgram() {
  const log = yield* Log;
  const http = yield* Http;
  const env = readEnv();
  const cluster = new ClusterFile(env.cluster, (why) => {
    log.error(why);
  });
  const db = openDb(env.db);
  for (const o of orphans(db)) log.warn(`a ${o.table} row (${o.rowid}) points at a missing ${o.parent}`);
  const conn = connection();
  const queue = docketQueue(conn);
  const base = { db, now: Date.now, cluster: () => cluster.get(), jobs: bullJobs(queue), log };
  // the changes feed and the features' services live as long as the service: closed by the finalizer below
  const runtime = ManagedRuntime.make(Layer.mergeAll(ChangesFeed.layer(db.$client), featuresOf(base)));
  const feed = yield* Effect.promise(() => runtime.runPromise(Effect.service(ChangesFeed)));
  const ctx = yield* Effect.promise(() => runtime.runPromise(contextOf));
  const mcp = mcpOf(ctx);
  const linkLayer = AgentLinks.layer(ctx, mcp, {
    secrets: env.secrets,
    onLive: (agent) => {
      void promoteFor(queue, agent).catch((error: unknown) => {
        log.warn(`promoting ${agent}'s calls failed:`, error);
      });
    },
  });
  const links = Effect.runSync(Effect.service(AgentLinks).pipe(Effect.provide(linkLayer)));
  const linear = { secrets: env.secrets, api: sdkLinear };
  const files = new FileStore(env.files);
  const sync = viewsOf(ctx, files, linear).linear;
  const worker = startWorker(conn, ctx, workers(ctx, links, sync, env.hub));
  const recovered = yield* Effect.promise(() => recoverStalled(queue));
  if (recovered.length) log.info(`stopped by a restart, back in line: ${recovered.join(', ')}`);
  for (const board of sync.syncedBoards()) yield* Effect.promise(() => ctx.jobs.linearSchedule(board, true));
  for (const board of sync.unrepairedBoards()) yield* Effect.promise(() => ctx.jobs.linearRepair(board));
  links.sync(ctx.cluster());
  const watch = every(CLUSTER_CHECK_MS, () => {
    links.sync(ctx.cluster());
  });
  const runsFollowed = runtime.runFork(followRuns(ctx));
  yield* scheduleQueued(ctx);
  const hubHost = new URL(env.hub).hostname;
  const app = buildApp(ctx, { trust: () => trustOf(env, gateKey(env.gateKey), false), linear, files }, links, {
    api: feed,
    allowed: (req) => fromHost(req.socket.remoteAddress, hubHost),
  });
  // bound to its own address on the hub's network alone: no agent's network or companion reaches it
  const published =
    env.publishedOwner && env.publishedAddress
      ? buildApp(ctx, { trust: () => trustOf(env, gateKey(env.gateKey), true), linear, files }, links)
      : null;
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      watch.cancel();
      await Effect.runPromise(Fiber.interrupt(runsFollowed));
      await runtime.dispose();
      links.stop();
      await published?.close();
      await app.close();
      await stopWorkers([worker]);
      await queue.close();
    }),
  );
  yield* http.serve(app, { host: '0.0.0.0', port: env.port });
  log.info(`listening on ${env.port}`);
  if (published) {
    yield* http.serve(published, { host: env.publishedAddress, port: env.publishedPort });
    log.info(`the published port's requests on ${env.publishedAddress}:${env.publishedPort}`);
  } else if (env.publishedOwner)
    log.error('DOCKET_PUBLISHED_OWNER is set without DOCKET_PUBLISHED_ADDRESS: not listening for it');
  return yield* Effect.never;
});

runMain(Effect.scoped(program).pipe(Effect.provide(Layer.mergeAll(Log.layer('docket'), Http.layer))));
