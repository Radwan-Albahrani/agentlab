// The channels service: the person's chat-app connections, each a channel actor with its lifecycle, inbound events on
// their companions' queues, sends from each attached companion's queue on a channel, the HTTP API, and the webhook
// server every WhatsApp channel's GOWA posts to. It starts with the channels last applied (channels.db), then applies the person's channels
// as agentctl renders them (config.ts) at start and whenever that file changes.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { signApproval } from '@agentlab/contracts/approval';
import { Channel, SERVICE_QUEUE_USER, WEBHOOK_PORT } from '@agentlab/contracts/channels';
import { logger } from '@agentlab/log';
import { connection, stopWorkers } from '@agentlab/queue';
import type { Worker } from 'bullmq';
import { buildApp } from './api.ts';
import { ConfigFile } from './config.ts';
import { channels, openDb } from './db/index.ts';
import { readEnv, readKeys } from './env.ts';
import { HttpHooks } from './hooks.ts';
import { QueueSink, sendWorker } from './queues.ts';
import { ChannelsService } from './service.ts';
import { clearStaging, STAGING_KEPT_MS } from './spool.ts';
import { webhookServer } from './webhook.ts';

async function main(): Promise<void> {
  const env = readEnv();
  const log = logger('channels');
  const db = openDb(join(env.data, 'channels.db'));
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
    const companion = [...service.actors.values()]
      .flatMap((a) => a.channel.attach)
      .find((a) => a.hooks === base)?.companion;
    const key = companion ? readKeys(env.keys).companions.get(companion) : undefined;
    return key ? { authorization: `Bearer ${key}` } : {};
  };
  // read at each press, so a key apply makes later works without a restart
  const approve = (button: { action: string; value: string }): string => {
    let pem = '';
    try {
      pem = readFileSync(env.approvalKey, 'utf8');
    } catch {
      return ''; // no key yet: the press goes on without an approval, and Accounts refuses what needs one
    }
    return signApproval(pem, 'chat', button);
  };
  const service: ChannelsService = new ChannelsService({
    db,
    log,
    sink,
    approve,
    hooks: new HttpHooks(log, { headers: hookHeaders }),
    paths: { secrets: env.secrets, spool },
    worker: (actor, companion) => {
      const w = sendWorker(actor.channel.id, companion, conn, async (job) => actor.sendQueued(companion, job.send));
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
    clearInterval(clearing);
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
