// The channels service: the person's chat-app connections, each a channel actor with its lifecycle, inbound events on
// their companions' queues, sends from each channel's queue, the HTTP API, and the webhook server every WhatsApp
// channel's GOWA posts to. It starts with the channels last applied (channels.db), then applies the person's channels
// as agentctl renders them (config.ts) at start and whenever that file changes.
import { join } from 'node:path';
import { Channel, WEBHOOK_PORT } from '@agentlab/contracts/channels';
import { logger } from '@agentlab/log';
import { connection, stopWorkers } from '@agentlab/queue';
import type { Worker } from 'bullmq';
import { buildApp } from './api.ts';
import { carried } from './carry.ts';
import { ConfigFile } from './config.ts';
import { channels, openDb } from './db/index.ts';
import { readEnv, readKeys } from './env.ts';
import { HttpHooks } from './hooks.ts';
import { QueueSink, sendWorker } from './queues.ts';
import { ChannelsService } from './service.ts';
import { webhookServer } from './webhook.ts';

async function main(): Promise<void> {
  const env = readEnv();
  const log = logger('channels');
  const db = openDb(join(env.data, 'channels.db'));
  const conn = connection();
  const sink = new QueueSink(conn);
  const workers: Worker[] = [];
  // a companion's hooks know the service by that companion's own key
  const hookHeaders = (base: string): Record<string, string> => {
    const companion = [...service.actors.values()]
      .flatMap((a) => a.channel.attach)
      .find((a) => a.hooks === base)?.companion;
    const key = companion ? readKeys(env.keys).companions.get(companion) : undefined;
    return key ? { authorization: `Bearer ${key}` } : {};
  };
  const service: ChannelsService = new ChannelsService({
    db,
    log,
    sink,
    hooks: new HttpHooks(log, { headers: hookHeaders }),
    paths: { secrets: env.secrets, spool: join(env.data, 'spool') },
    carry: carried(db, env.data, log),
    worker: (actor) => {
      const w = sendWorker(actor.channel.id, conn, async (job) => actor.send(job.companion, job.send));
      workers.push(w);
      return w;
    },
  });
  const known = db
    .select()
    .from(channels)
    .all()
    .flatMap((r) => {
      const parsed = Channel.safeParse(r.config);
      return parsed.success ? [parsed.data] : [];
    });
  await service.apply(known);
  const config = new ConfigFile(env.config, service, log);
  await config.check();
  config.watch();
  const app = buildApp(service, () => readKeys(env.keys));
  await app.listen({ host: '0.0.0.0', port: env.port });
  const hooks = webhookServer(service, WEBHOOK_PORT);
  log.info(`listening on ${env.port} (webhooks on ${WEBHOOK_PORT}) with ${service.actors.size} channel(s)`);
  const stop = async (): Promise<void> => {
    config.stop();
    await hooks.stop(true);
    await app.close();
    await stopWorkers(workers.filter((w) => !w.closing));
    await service.stop();
    await sink.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop());
  process.on('SIGINT', () => void stop());
}

await main();
