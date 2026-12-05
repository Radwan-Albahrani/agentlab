// The channels service: the person's chat-app connections, each a channel actor with its lifecycle, inbound events on
// their companions' queues, sends from each channel's queue, and the HTTP API. It starts with the channels last applied
// (channels.db) and takes the cluster's from the watcher through POST /api/channels/apply.
import { join } from 'node:path';
import { Channel } from '@agentlab/contracts/channels';
import { logger } from '@agentlab/log';
import { connection, stopWorkers } from '@agentlab/queue';
import type { Worker } from 'bullmq';
import { buildApp } from './api.ts';
import { channels, openDb } from './db/index.ts';
import { readEnv, readKeys } from './env.ts';
import { HttpHooks } from './hooks.ts';
import { QueueSink, sendWorker } from './queues.ts';
import { ChannelsService } from './service.ts';

async function main(): Promise<void> {
  const env = readEnv();
  const log = logger('channels');
  const db = openDb(join(env.data, 'channels.db'));
  const conn = connection();
  const sink = new QueueSink(conn);
  const workers: Worker[] = [];
  const service = new ChannelsService({
    db,
    log,
    sink,
    hooks: new HttpHooks(log),
    paths: { secrets: env.secrets, files: join(env.data, 'files'), spool: join(env.data, 'spool') },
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
  const app = buildApp(service, () => readKeys(env.keys));
  await app.listen({ host: '0.0.0.0', port: env.port });
  log.info(`listening on ${env.port} with ${known.length} channel(s)`);
  const stop = async (): Promise<void> => {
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
