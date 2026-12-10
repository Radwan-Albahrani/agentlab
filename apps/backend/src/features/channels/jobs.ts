// The service's queues on the person's Valkey (utils/channel-jobs.ts has the jobs): the sink that delivers inbound
// events to the attached companions' queues, and a companion's send worker on a channel.
import { Context, Effect, Layer } from 'effect';
import { outboundQueue, type Inbound as InboundData, type Outbound, type Sent } from '@agentlab/core/channels';
import { add, handle, queueOf, workerOf } from '@agentlab/platform/queue';
import { UnrecoverableError, type ConnectionOptions, type Queue, type Worker } from 'bullmq';
import { errorText } from '@agentlab/platform/utils/text';
import { NotLive } from './errors.ts';
import type { Sink } from './runtime.service.ts';
import { inboundJob, outboundJob } from './utils/channel-jobs.ts';

export interface QueueSink extends Sink {
  close(): Promise<void>;
}

export class ChannelsJobs extends Context.Service<
  ChannelsJobs,
  {
    // inbound events into each companion's queue on `connection`, one job per id
    readonly sink: (connection: ConnectionOptions) => QueueSink;
    // A companion's send worker on a channel: each job's send goes through `send`; a channel not live yet makes the job
    // try again.
    readonly sendWorker: (
      channel: string,
      companion: string,
      connection: ConnectionOptions,
      send: (data: Outbound) => Promise<Sent>,
    ) => Worker;
  }
>()('agentlab/channels/ChannelsJobs', {
  make: Effect.succeed({
    sink: (connection) => {
      const queues = new Map<string, Queue>();
      return {
        deliver: async (companion: string, inbound: InboundData, jobId: string): Promise<void> => {
          const def = inboundJob(companion);
          let q = queues.get(companion);
          if (!q) {
            q = queueOf(def.queue, connection);
            queues.set(companion, q);
          }
          await add(q, def, inbound, { jobId });
        },
        close: async (): Promise<void> => {
          await Promise.all([...queues.values()].map((q) => q.close()));
          queues.clear();
        },
      };
    },
    sendWorker: (channel, companion, connection, send) =>
      workerOf(
        outboundQueue(channel, companion),
        [
          handle(outboundJob(channel, companion), async (data) => {
            try {
              return await send(data);
            } catch (error) {
              if (error instanceof NotLive) throw error;
              throw new UnrecoverableError(errorText(error));
            }
          }),
        ],
        connection,
        { concurrency: 1 },
      ),
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
