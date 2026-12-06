// The watch's jobs on the agent's own queue (`watch`, its Valkey): each step a job the hub's Jobs page shows and
// controls, the release poll and the ticks job schedulers, the window's end a delayed job. Job ids come from the
// watch, so a step sent twice is one job.
import type { ConnectionOptions, Job, Queue, Worker } from 'bullmq';
import { DelayedError } from 'bullmq';
import { add, defineJob, handle, workerOf, type JobDef } from '@agentlab/queue';
import { z } from 'zod';
import type { Ctx } from '../ctx.ts';
import * as engine from './engine.ts';

export const WATCH = engine.WATCH;

const Id = z.object({ watchId: z.string().min(1) });
const Step = Id.extend({
  sent: z.boolean().default(false),
  reminded: z.boolean().default(false),
  since: z.number().default(0),
});
const HitStep = Step.extend({ hitId: z.string().min(1) });
const short = (id: string) => id.replace(/-[a-z0-9]+$/, '').replace(/-(\d+)$/, '#$1');
const opts = {
  attempts: 3,
  backoff: { type: 'exponential' as const, delay: 30_000 },
  removeOnComplete: { age: 86400 },
};

export const explore = defineJob({
  queue: WATCH,
  name: 'watch-explore',
  schema: Step,
  title: (d) => `Map the logs and errors of ${short(d.watchId)}`,
  options: { ...opts, attempts: 2 },
});
export const validate = defineJob({
  queue: WATCH,
  name: 'watch-validate',
  schema: Id,
  title: (d) => `Try the monitors of ${short(d.watchId)}`,
  options: opts,
});
export const release = defineJob({
  queue: WATCH,
  name: 'watch-release',
  schema: Id,
  title: (d) => `See whether ${short(d.watchId)} is in production`,
  options: { ...opts, removeOnComplete: true, removeOnFail: { age: 86400 } },
});
export const baseline = defineJob({
  queue: WATCH,
  name: 'watch-baseline',
  schema: Id,
  title: (d) => `Take the usual levels before ${short(d.watchId)}'s release`,
  options: opts,
});
export const tick = defineJob({
  queue: WATCH,
  name: 'watch-tick',
  schema: Id,
  title: (d) => `Check ${short(d.watchId)} in production`,
  options: { ...opts, removeOnComplete: { count: 200 } },
});
export const wake = defineJob({
  queue: WATCH,
  name: 'watch-wake',
  schema: HitStep,
  title: (d) => `Triage what fired on ${short(d.watchId)}`,
  options: { ...opts, attempts: 2 },
});
export const fix = defineJob({
  queue: WATCH,
  name: 'watch-fix',
  schema: HitStep,
  title: (d) => `Draft the fix for ${short(d.watchId)}`,
  options: { ...opts, attempts: 2 },
});
export const review = defineJob({
  queue: WATCH,
  name: 'watch-review',
  schema: HitStep.pick({ watchId: true, hitId: true }),
  title: (d) => `Look for the review of ${short(d.watchId)}'s fix`,
  options: { ...opts, removeOnComplete: true, removeOnFail: { age: 86400 } }, // one short look a minute
});
export const merge = defineJob({
  queue: WATCH,
  name: 'watch-merge',
  schema: HitStep.pick({ watchId: true, hitId: true }),
  title: (d) => `Merge the fix for ${short(d.watchId)}`,
  options: { ...opts, attempts: 1, removeOnComplete: true, removeOnFail: { age: 86400 } }, // its id comes back on a re-merge
});
export const investigate = defineJob({
  queue: WATCH,
  name: 'watch-investigate',
  schema: Step.extend({ claimId: z.string().min(1) }),
  title: (d) => `Look into a claim of ${short(d.watchId)} production didn't confirm`,
  options: { ...opts, attempts: 2 },
});
export const end = defineJob({
  queue: WATCH,
  name: 'watch-end',
  schema: Id,
  title: (d) => `End the watch on ${short(d.watchId)}`,
  options: opts,
});
export const signin = defineJob({
  queue: WATCH,
  name: 'watch-signin',
  schema: z.object({ server: z.string().min(1) }),
  title: (d) => `Keep the ${d.server} sign-in fresh`,
  options: { ...opts, removeOnComplete: true },
});

export const WATCH_DEFS: JobDef[] = [
  explore,
  validate,
  release,
  baseline,
  tick,
  wake,
  fix,
  review,
  merge,
  end,
  investigate,
  signin,
];
const BY_NAME = new Map<string, JobDef>(WATCH_DEFS.map((def) => [def.name, def]));

// The queue behind the engine's steps.
export function bullJobs(queue: Queue): engine.WatchJobs {
  return {
    add: async (name, data, o = {}) => {
      const def = BY_NAME.get(name);
      if (!def) throw new Error(`no watch job ${name}`);
      await add(queue, def, data as never, {
        ...(o.id ? { jobId: o.id } : {}),
        ...(o.delayMs ? { delay: o.delayMs } : {}),
      });
    },
    cancel: async (id) => {
      const job = await queue.getJob(id);
      if (job && (await job.isDelayed())) await job.remove();
    },
    every: async (key, everyMs, name, data) => {
      const def = BY_NAME.get(name);
      if (!def) throw new Error(`no watch job ${name}`);
      const found = await queue.getJobScheduler(key);
      if (found?.every === everyMs) return;
      await queue.upsertJobScheduler(
        key,
        { every: everyMs },
        { name, data: def.schema.parse(data), opts: def.options },
      );
    },
    unschedule: async (key) => {
      await queue.removeJobScheduler(key);
    },
    next: async (key) => (await queue.getJobScheduler(key))?.next ?? null,
  };
}

// A step's checkpoint: what it did so far kept on its job, so a step picked up again after a crash follows the same chat.
function checkpointOf(job: Job): engine.Checkpoint {
  return async (patch) => {
    await job.updateData({ ...(job.data as object), ...patch });
  };
}

// Waits out a usage limit: the job goes back to the queue until then, without using up a try.
async function later(job: Job, error: unknown): Promise<never> {
  if (error instanceof engine.Later && job.token) {
    await job.moveToDelayed(error.untilMs, job.token);
    throw new DelayedError('waiting out the usage limit');
  }
  throw error;
}

export function watchWorker(ctx: Ctx, d: engine.WatchDeps, connection: ConnectionOptions): Worker {
  const step =
    <T>(fn: (data: T, job: Job) => Promise<void>) =>
    async (data: T, job: Job) => {
      try {
        await fn(data, job);
      } catch (error) {
        await later(job, error);
      }
    };
  const worker = workerOf(
    WATCH,
    [
      handle(
        explore,
        step((data, job) => engine.explore(d, data, checkpointOf(job))),
      ),
      handle(validate, (data) => engine.validate(d, data)),
      handle(release, (data) => engine.release(d, data)),
      handle(baseline, (data) => engine.baseline(d, data)),
      handle(tick, (data) => engine.tick(d, data)),
      handle(
        wake,
        step((data, job) => engine.wake(d, data, checkpointOf(job))),
      ),
      handle(
        fix,
        step((data, job) => engine.fix(d, data, checkpointOf(job))),
      ),
      handle(review, (data) => engine.review(d, data)),
      handle(merge, (data) => engine.merge(d, data)),
      handle(end, (data) => engine.end(d, data)),
      handle(
        investigate,
        step((data, job) => engine.investigate(d, data, checkpointOf(job))),
      ),
      handle(signin, (data) => engine.signin(d, data)),
    ],
    connection,
    // a watch runs one chat step at a time (exploring, triaging, fixing, looking into a claim), so ticks always have 3
    { concurrency: engine.MAX_ACTIVE + 3 },
  );
  worker.on('failed', (job, error) => {
    ctx.log.warn(
      `watch job ${job?.name ?? '?'} ${job?.id ?? ''} failed (try ${job?.attemptsMade ?? 0}):`,
      error.message,
    );
    if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) {
      void engine.jobFailed(d, job.name, job.data as Record<string, unknown>, error.message).catch((e: unknown) => {
        ctx.log.error(`watch job ${job.name}: telling its watch it failed:`, e);
      });
    }
  });
  worker.on('error', (error) => {
    ctx.log.error('watch worker:', error);
  });
  return worker;
}
