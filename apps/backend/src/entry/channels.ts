// The channels service: the person's chat-app connections, each a channel actor with its lifecycle, inbound events on
// their companions' queues, sends from each attached companion's queue on a channel, the HTTP API, and the webhook
// server every WhatsApp channel's GOWA posts to. It starts with the channels last applied (channels.db), then applies
// the person's channels as agentctl renders them (config.service.ts) at start and whenever that file changes.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import Fastify from 'fastify';
import { SERVICE_QUEUE_USER, WEBHOOK_PORT } from '@agentlab/core/channels';
import { initWideEvents, logger } from '@agentlab/platform/log';
import { connection, stopWorkers } from '@agentlab/platform/queue';
import type { Worker } from 'bullmq';
import {
  clearStaging,
  ConfigFile,
  HttpHooks,
  keyApprover,
  QueueSink,
  sendWorker,
  STAGING_KEPT_MS,
} from '../features/channels/channels/index.ts';
import { featuresOf, type Features } from '../channels/layers.ts';
import { openChannels } from '../channels/utils/db.ts';
import { readEnv, readKeys } from '../channels/utils/env.ts';

async function main(): Promise<void> {
  initWideEvents('channels');
  const env = readEnv();
  const log = logger('channels');
  const { db, orphans } = openChannels(join(env.data, 'channels.db'));
  for (const line of orphans) log.warn(`channels.db v2 leaves out ${line}`);
  const conn = connection(undefined, {
    username: SERVICE_QUEUE_USER,
    password: readFileSync(env.queueKey, 'utf8').trim(),
  });
  const sink = new QueueSink(conn);
  const workers: Worker[] = [];
  // copies left by sends and reads a crash or a stop cut short: all of them now, then any an hour old
  const spool = join(env.data, 'spool');
  const cleared = (names: string[]): void => {
    if (names.length) log.info(`cleared ${names.length} staging copies left over`);
  };
  cleared(clearStaging(spool, 0));
  const clearing = setInterval(() => {
    cleared(clearStaging(spool, STAGING_KEPT_MS));
  }, STAGING_KEPT_MS / 6);
  // a companion's hooks know the service by that companion's own key
  const hookHeaders = (base: string): Record<string, string> => {
    const companion = [...features.service.actors.values()]
      .flatMap((a) => a.channel.attach)
      .find((a) => a.hooks === base)?.companion;
    const key = companion ? readKeys(env.keys).companions.get(companion) : undefined;
    return key ? { authorization: `Bearer ${key}` } : {};
  };
  const features: Features = featuresOf(db, {
    log,
    sink,
    approve: keyApprover(env.approvalKey, log),
    hooks: new HttpHooks(log, { headers: hookHeaders }),
    paths: { secrets: env.secrets, spool },
    worker: (actor, companion) => {
      const w = sendWorker(actor.channel.id, companion, conn, async (job) => actor.sendQueued(companion, job.send));
      workers.push(w);
      return w;
    },
  });
  await Effect.runPromise(features.service.start());
  const config = new ConfigFile(env.config, (list) => Effect.runPromise(features.service.apply(list)), log);
  await config.check();
  config.watch();
  const app = Fastify({ logger: false, bodyLimit: 1 << 20 });
  features.controller.routes(app, () => readKeys(env.keys));
  await app.listen({ host: '0.0.0.0', port: env.port });
  const hooks = Fastify({ logger: false, bodyLimit: 1 << 20 });
  features.controller.webhooks(hooks);
  await hooks.listen({ host: '0.0.0.0', port: WEBHOOK_PORT });
  log.info(`listening on ${env.port} (webhooks on ${WEBHOOK_PORT}) with ${features.service.actors.size} channel(s)`);
  const stop = async (): Promise<void> => {
    config.stop();
    clearInterval(clearing);
    await hooks.close();
    await app.close();
    await stopWorkers(workers.filter((w) => !w.closing));
    await Effect.runPromise(features.service.stop());
    await sink.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop());
  process.on('SIGINT', () => void stop());
}

await main();
