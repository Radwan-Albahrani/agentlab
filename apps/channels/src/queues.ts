// The service's queues on the person's Valkey: inbound events into `channel-in.<companion>` (job id
// `<channel>.<conversation>.<app event id>`, so a replay or a re-delivery never queues twice; the companion's one worker
// keeps the order), and each companion's sends to a channel from `channel-out.<channel>.<companion>` (job id the
// companion's key, so a retry never sends twice). Only that companion's Valkey user may write there, so the queue a send
// came from is who sent it.
import {
  INBOUND_JOB,
  inboundQueue,
  Inbound,
  Outbound,
  OUTBOUND_JOB,
  OUTBOUND_TRIES,
  outboundQueue,
  type Inbound as InboundData,
  type Sent,
} from '@agentlab/core/channels';
import { add, defineJob, handle, queueOf, stopWorkers, workerOf, type JobDef } from '@agentlab/platform/queue';
import { UnrecoverableError, type ConnectionOptions, type Queue, type Worker } from 'bullmq';
import type { Sink } from './actor.ts';
import { NotLive } from './errors.ts';

export function inboundJob(companion: string): JobDef<typeof Inbound> {
  return defineJob({
    queue: inboundQueue(companion),
    name: INBOUND_JOB,
    schema: Inbound,
    title: (d) => `${d.kind} on ${d.channel}`,
  });
}

export function outboundJob(channel: string, companion: string): JobDef<typeof Outbound> {
  return defineJob({
    queue: outboundQueue(channel, companion),
    name: OUTBOUND_JOB,
    schema: Outbound,
    title: (d) => `${d.send.op} by ${companion}`,
    options: { ...OUTBOUND_TRIES, backoff: { ...OUTBOUND_TRIES.backoff } },
  });
}

export class QueueSink implements Sink {
  private readonly queues = new Map<string, Queue>();
  private readonly connection: ConnectionOptions;

  constructor(connection: ConnectionOptions) {
    this.connection = connection;
  }

  async deliver(companion: string, inbound: InboundData, jobId: string): Promise<void> {
    const def = inboundJob(companion);
    let q = this.queues.get(companion);
    if (!q) {
      q = queueOf(def.queue, this.connection);
      this.queues.set(companion, q);
    }
    await add(q, def, inbound, { jobId });
  }

  async close(): Promise<void> {
    await Promise.all([...this.queues.values()].map((q) => q.close()));
    this.queues.clear();
  }
}

// A companion's send worker on a channel: each job's send goes through `send`; a channel not live yet makes the job
// try again.
export function sendWorker(
  channel: string,
  companion: string,
  connection: ConnectionOptions,
  send: (data: Outbound) => Promise<Sent>,
): Worker {
  return workerOf(
    outboundQueue(channel, companion),
    [
      handle(outboundJob(channel, companion), async (data) => {
        try {
          return await send(data);
        } catch (error) {
          if (error instanceof NotLive) throw error;
          throw new UnrecoverableError(error instanceof Error ? error.message : String(error));
        }
      }),
    ],
    connection,
    { concurrency: 1 },
  );
}

export { stopWorkers };
