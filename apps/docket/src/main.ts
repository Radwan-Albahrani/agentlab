// The Docket service: its database, its queue and worker, its links to the agents, and its HTTP app for the hub.
import { ClusterFile } from '@agentlab/cluster';
import { connection, recoverStalled, stopWorkers } from '@agentlab/queue';
import { logger } from '@agentlab/log';
import { keyBytes } from '@agentlab/scope';
import { readFileSync } from 'node:fs';
import { buildApp, workers } from './app.ts';
import type { Ctx } from './ctx.ts';
import { openDb } from './db/index.ts';
import { readEnv, trustOf } from './env.ts';
import { FileStore } from './files.ts';
import { bullJobs, docketQueue, promoteFor, startWorker } from './jobs/queue.ts';
import { Links } from './link/dialer.ts';
import { sdkLinear } from './linear/api.ts';
import { linearBoards, unrepaired } from './linear/sync.ts';
import { Mcp } from './mcp/server.ts';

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
  const db = openDb(env.db);
  const conn = connection();
  const queue = docketQueue(conn);
  const ctx: Ctx = { db, now: Date.now, cluster: () => cluster.get(), jobs: bullJobs(queue), log };
  const mcp = new Mcp(ctx);
  const links = new Links(ctx, mcp, {
    secrets: env.secrets,
    onLive: (agent) => {
      void promoteFor(queue, agent).catch((error: unknown) => {
        log.warn(`promoting ${agent}'s calls failed:`, error);
      });
    },
  });
  const linear = { secrets: env.secrets, api: sdkLinear };
  const worker = startWorker(conn, ctx, workers(ctx, links, linear, env.hub));
  const recovered = await recoverStalled(queue);
  if (recovered.length) log.info(`stopped by a restart, back in line: ${recovered.join(', ')}`);
  for (const board of linearBoards(ctx)) await ctx.jobs.linearSchedule(board, true);
  for (const board of unrepaired(ctx)) await ctx.jobs.linearRepair(board);
  links.sync(ctx.cluster());
  const watch = setInterval(() => {
    links.sync(ctx.cluster());
  }, CLUSTER_CHECK_MS);
  const files = new FileStore(env.files);
  const app = buildApp(ctx, { trust: () => trustOf(env, gateKey(env.gateKey), false), linear, files }, links);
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
