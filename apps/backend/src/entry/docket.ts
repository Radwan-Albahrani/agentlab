// The Docket service: its database and changes feed, its queue and worker, its links to the agents, and its HTTP app
// for the hub.
import { ChangesFeed } from '@agentlab/platform/changes';
import { ClusterFile } from '@agentlab/platform/cluster';
import { connection, recoverStalled, stopWorkers } from '@agentlab/platform/queue';
import { initWideEvents, logger } from '@agentlab/platform/log';
import { fromHost, keyBytes } from '@agentlab/platform/auth';
import { Effect, Fiber, Layer, ManagedRuntime } from 'effect';
import { readFileSync } from 'node:fs';
import { buildApp, workers } from '../docket/app.ts';
import { openDb } from './docket/db.ts';
import { orphans } from '../utils/database.ts';
import { readEnv, trustOf } from './docket/env.ts';
import { FileStore } from '../features/files/index.ts';
import { bullJobs, docketQueue, promoteFor, startWorker } from './docket/queue.ts';
import { AgentLinks } from '../features/agent-link/index.ts';
import { LinearSyncService, sdkLinear } from '../features/linear-sync/index.ts';
import { Mcp } from '../docket/mcp/server.ts';
import { contextOf, featuresOf } from '../docket/services.ts';
import { followRuns, scheduleQueued } from '../features/runs/docket/index.ts';

const CLUSTER_CHECK_MS = 5000; // a new or removed agent is dialled or dropped this soon

function gateKey(path: string): Uint8Array | undefined {
  try {
    const bytes = keyBytes(readFileSync(path, 'utf8'));
    return bytes.length ? bytes : undefined;
  } catch {
    return undefined;
  }
}

async function main(): Promise<void> {
  const env = readEnv();
  const log = logger('docket');
  const cluster = new ClusterFile(env.cluster, (why) => {
    log.error(why);
  });
  initWideEvents('docket');
  const db = openDb(env.db);
  for (const o of orphans(db)) log.warn(`a ${o.table} row (${o.rowid}) points at a missing ${o.parent}`);
  const conn = connection();
  const queue = docketQueue(conn);
  const base = { db, now: Date.now, cluster: () => cluster.get(), jobs: bullJobs(queue), log };
  // the changes feed and the features' services live as long as the service: closed by `stop`
  const runtime = ManagedRuntime.make(Layer.mergeAll(ChangesFeed.layer(db.$client), featuresOf(base)));
  const feed = await runtime.runPromise(Effect.service(ChangesFeed));
  const ctx = await runtime.runPromise(contextOf);
  const mcp = new Mcp(ctx);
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
  const sync = new LinearSyncService(ctx, linear);
  const worker = startWorker(conn, ctx, workers(ctx, links, sync, env.hub));
  const recovered = await recoverStalled(queue);
  if (recovered.length) log.info(`stopped by a restart, back in line: ${recovered.join(', ')}`);
  for (const board of sync.syncedBoards()) await ctx.jobs.linearSchedule(board, true);
  for (const board of sync.unrepairedBoards()) await ctx.jobs.linearRepair(board);
  links.sync(ctx.cluster());
  const watch = setInterval(() => {
    links.sync(ctx.cluster());
  }, CLUSTER_CHECK_MS);
  const runsFollowed = runtime.runFork(followRuns(ctx));
  await Effect.runPromise(scheduleQueued(ctx));
  const files = new FileStore(env.files);
  const hubHost = new URL(env.hub).hostname;
  const app = buildApp(ctx, { trust: () => trustOf(env, gateKey(env.gateKey), false), linear, files }, links, {
    api: feed,
    allowed: (req) => fromHost(req.socket.remoteAddress, hubHost),
  });
  await app.listen({ host: '0.0.0.0', port: env.port });
  log.info(`listening on ${env.port}`);
  // bound to its own address on the hub's network alone: no agent's network or companion reaches it
  const published =
    env.publishedOwner && env.publishedAddress
      ? buildApp(ctx, { trust: () => trustOf(env, gateKey(env.gateKey), true), linear, files }, links)
      : null;
  if (published) {
    await published.listen({ host: env.publishedAddress, port: env.publishedPort });
    log.info(`the published port's requests on ${env.publishedAddress}:${env.publishedPort}`);
  } else if (env.publishedOwner)
    log.error('DOCKET_PUBLISHED_OWNER is set without DOCKET_PUBLISHED_ADDRESS: not listening for it');
  const stop = async (): Promise<void> => {
    clearInterval(watch);
    await Effect.runPromise(Fiber.interrupt(runsFollowed));
    await runtime.dispose();
    links.stop();
    await published?.close();
    await app.close();
    await stopWorkers([worker]);
    await queue.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop());
  process.on('SIGINT', () => void stop());
}

await main();
