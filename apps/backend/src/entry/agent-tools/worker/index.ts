// The agent-worker program: this agent's background work for its tools, as jobs in the agent's own queue (Valkey on
// /run/agent/queue.sock): keeping the tools and T3 current (`tools-update`) and stopping idle orphans (`janitor`).
// Its own supervisord program, so a hung update never blocks the Accounts app.
import { homedir } from 'node:os';
import { initWideEvents, logger } from '@agentlab/platform/log';
import { connection, defineJob, handle, queueOf, stopWorkers, workerOf } from '@agentlab/platform/queue';
import type { ConnectionOptions, Queue, Worker } from 'bullmq';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { z } from 'zod';
import { CleanupOrphansService } from '@/features/cleanup/index.ts';
import { ToolboxLayer, ToolboxService } from '@/features/toolbox/index.ts';
import { migrate } from '@/core/migrate/agent-tools.ts';

// Its own queue in the agent's Valkey: the Accounts app's worker runs the queue `agent`, and a worker fails any job
// it has no handler for.
export const QUEUE = 'tools';
const log = logger('agent-worker');

// Both repeat on a schedule: a failed check is tried at the next one, and the last failures say enough.
// (a run that went fine is the schedule's last run, not a job to keep)
const REPEATING = { attempts: 1, removeOnComplete: { count: 20 }, removeOnFail: { count: 100 } };

export const toolsUpdate = defineJob({
  queue: QUEUE,
  name: 'tools-update',
  schema: z.object({}),
  title: () => 'Update the tools and move T3 to the installed version',
  options: REPEATING,
});

export const janitorLook = defineJob({
  queue: QUEUE,
  name: 'janitor',
  schema: z.object({}),
  title: () => 'Stop idle orphan processes',
  options: REPEATING,
});

export const JOBS = [toolsUpdate, janitorLook];
export const CHECK_EVERY_MS = 5 * 60_000; // T3 waiting on a busy chat is looked at again this often
export const FIRST_CHECK_MS = 120_000; // T3 starts first
export const JANITOR_EVERY_MS = 60_000;

export interface Work {
  check: () => Promise<unknown>;
  look: () => Promise<unknown>;
}

export interface Timing {
  checkEveryMs: number;
  firstCheckMs: number;
  janitorEveryMs: number;
}

export const TIMING: Timing = {
  checkEveryMs: CHECK_EVERY_MS,
  firstCheckMs: FIRST_CHECK_MS,
  janitorEveryMs: JANITOR_EVERY_MS,
};

export async function start(
  conn: ConnectionOptions,
  work: Work,
  timing: Timing = TIMING,
  queueName = QUEUE,
): Promise<{ queue: Queue; worker: Worker }> {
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
  const worker = workerOf(
    queueName,
    [handle({ ...toolsUpdate, queue: queueName }, work.check), handle({ ...janitorLook, queue: queueName }, work.look)],
    conn,
    { concurrency: 1 }, // one at a time: an update never overlaps the next check
  );
  worker.on('failed', (job, error) => {
    log.error(`${job?.name ?? 'a job'} failed:`, error);
  });
  return { queue, worker };
}

export async function main(): Promise<void> {
  Effect.runSync(migrate(homedir()));
  initWideEvents('agent-worker');
  const services = ManagedRuntime.make(Layer.mergeAll(ToolboxLayer, CleanupOrphansService.layer));
  const { queue, worker } = await start(connection(), {
    check: () => services.runPromise(Effect.flatMap(Effect.service(ToolboxService), (t) => t.update)),
    look: () =>
      services.runPromise(
        Effect.flatMap(Effect.service(CleanupOrphansService), (o) => Effect.map(o.look, (stopped) => ({ stopped }))),
      ),
  });
  const stop = (): void => {
    void stopWorkers([worker])
      .then(() => queue.close())
      .then(() => services.dispose())
      .then(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  log.info(`started: tools every ${CHECK_EVERY_MS / 60_000} min, janitor every ${JANITOR_EVERY_MS / 1000} s`);
}
