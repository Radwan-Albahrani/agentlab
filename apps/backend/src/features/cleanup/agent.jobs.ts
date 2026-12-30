// The agent-worker's queue: this agent's background work, as jobs in the agent's own queue: the janitor's look for idle
// orphans and the toolbox's update of the tools and T3. It is its own supervisord program, so a hung update never
// blocks the Accounts app. `start` puts the two schedules in the queue and runs their worker. (It sits here, not in the
// toolbox, so the toolbox's commands, which start on every use, never load the queue.)
import { logger } from '@agentlab/platform/log';
import { handle, queueOf, workerOf } from '@agentlab/platform/queue';
import type { ConnectionOptions, Queue, Worker } from 'bullmq';
import { Context, Effect, Layer } from 'effect';
import { failing, type CheckFailed } from '@/core/errors.ts';
import { janitorLook, keepMain, QUEUE, TIMING, toolsUpdate, type Timing, type Work } from './utils/agent-jobs.ts';

const log = logger('agent-worker');

export class CleanupAgentJobs extends Context.Service<
  CleanupAgentJobs,
  {
    readonly start: (
      conn: ConnectionOptions,
      work: Work,
      timing?: Timing,
      queueName?: string,
    ) => Effect.Effect<{ queue: Queue; worker: Worker }, CheckFailed>;
  }
>()('agentlab/cleanup/CleanupAgentJobs', {
  make: Effect.succeed({
    start: (conn: ConnectionOptions, work: Work, timing: Timing = TIMING, queueName: string = QUEUE) =>
      Effect.tryPromise({
        try: async () => {
          const queue = queueOf(queueName, conn);
          await queue.upsertJobScheduler(
            toolsUpdate.name,
            { every: timing.checkEveryMs, startDate: Date.now() + timing.firstCheckMs },
            { name: toolsUpdate.name, data: {}, opts: toolsUpdate.options },
          );
          await queue.upsertJobScheduler(
            janitorLook.name,
            { every: timing.janitorEveryMs },
            { name: janitorLook.name, data: {}, opts: janitorLook.options },
          );
          // spread out: agents on one machine don't all fetch at once
          await queue.upsertJobScheduler(
            keepMain.name,
            {
              every: timing.followEveryMs,
              startDate: Date.now() + Math.floor(Math.random() * timing.followEveryMs),
            },
            { name: keepMain.name, data: {}, opts: keepMain.options },
          );
          const worker = workerOf(
            queueName,
            [
              handle({ ...toolsUpdate, queue: queueName }, work.check),
              handle({ ...janitorLook, queue: queueName }, work.look),
              handle({ ...keepMain, queue: queueName }, work.follow),
            ],
            conn,
            { concurrency: 1 }, // one at a time: an update never overlaps the next check
          );
          worker.on('failed', (job, error) => {
            log.error(`${job?.name ?? 'a job'} failed:`, error);
          });
          return { queue, worker };
        },
        catch: failing('agent worker'),
      }),
  }),
}) {
  static readonly layer: Layer.Layer<CleanupAgentJobs> = Layer.effect(this, this.make);
}
