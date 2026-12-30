// Adding host jobs. Ids name what a job is about where adding it twice must be a no-op; work that may come again later
// (a cleanup, a network fix) is deduplicated only while one is waiting or running.
import { randomBytes } from 'node:crypto';
import type { Manage } from '@agentlab/core/host';
import { add, clearFailedRuns } from '@agentlab/platform/queue';
import type { Job, Queue, Worker } from 'bullmq';
import type { Enqueue, JobRef, NetworkFixData } from '@/core/host-context.ts';
import {
  type BUILDS,
  CHORES,
  convertJob,
  HOST,
  janitorJob,
  janitorPreviewJob,
  joinJob,
  manageJob,
  NETWORK,
  REQUESTS,
  requestJob,
  t3FrontendJob,
} from './defs.ts';
import type { Request } from '@agentlab/platform/requests';

export type Queues = Record<typeof HOST | typeof REQUESTS | typeof CHORES | typeof NETWORK | typeof BUILDS, Queue>;

// null: a job a person cancelled, not added again
const ref = (job: Job | null): JobRef => ({ queue: job?.queueName ?? '', id: job?.id ?? '' });

// A new id in order and never reused: epoch ms, then random (BullMQ refuses ':' in an id).
export function newId(prefix: string, at = Date.now()): string {
  return `${prefix}-${at}-${randomBytes(4).toString('hex')}`;
}

// The cleanups under way and in line (a schedule's next run, not yet due, is neither).
async function cleanups(chores: Queue): Promise<{ running: Job | undefined; waiting: Job | undefined }> {
  const real = (job: Job): boolean => job.name === janitorJob.name;
  const [active, queued] = await Promise.all([
    chores.getJobs(['active']),
    chores.getJobs(['waiting', 'prioritized', 'delayed']),
  ]);
  // One in line is `active` for a moment each time it looks: the running one is the one picked up first.
  const [running, ...looking] = active.filter(real).sort((a, b) => (a.processedOn ?? 0) - (b.processedOn ?? 0));
  return {
    running,
    waiting:
      looking.find((j) => j.timestamp > (running?.processedOn ?? 0)) ??
      queued.find((j) => real(j) && (!j.repeatJobKey || j.attemptsStarted > 0)),
  };
}

// A later cleanup, under way or in line, is the retry of one that failed: the old failure asks nothing of anyone.
const clearFailedCleanups = (chores: Queue): Promise<void> =>
  clearFailedRuns(chores, (failed) => failed.name === janitorJob.name);

export function clearFailedOnStart(worker: Worker, chores: Queue): void {
  worker.on('active', (job) => {
    if (job.name === janitorJob.name) clearFailedCleanups(chores).catch(() => undefined);
  });
}

// One cleanup at a time on a host: a request joins the one waiting or running. A disk alert (`after`) that finds only a
// running one gets one more run after it, since that one may be past the steps that would free its space.
export async function addCleanup(chores: Queue, why: string, after: boolean): Promise<JobRef> {
  await clearFailedCleanups(chores);
  const { running, waiting } = await cleanups(chores);
  if (waiting) return ref(waiting);
  if (running && !after) return ref(running);
  const id = running ? `janitor-after-${running.id}` : 'janitor';
  return ref(await add(chores, janitorJob, { why }, { deduplication: { id } }));
}

// A preview joins any cleanup waiting or running.
export async function addPreview(chores: Queue): Promise<JobRef> {
  const { running, waiting } = await cleanups(chores);
  const live = waiting ?? running;
  if (live) return ref(live);
  return ref(await add(chores, janitorPreviewJob, {}, { deduplication: { id: janitorPreviewJob.name } }));
}

export function enqueueOf(queues: Queues): Enqueue & {
  request: (agent: string, request: Request, legacy?: string) => Promise<JobRef>;
} {
  return {
    manage: async (job: Manage, by: string) =>
      ref(await add(queues[HOST], manageJob, { job, by }, { jobId: newId('manage') })),
    convert: async (disk: string, by: string) =>
      ref(await add(queues[HOST], convertJob, { disk, by }, { jobId: newId('convert') })),
    janitor: (why: string) => addCleanup(queues[CHORES], why, true),
    // one build at a time: asked again while one waits or runs, it is the same job
    t3Frontend: async (why: string) =>
      ref(await add(queues[CHORES], t3FrontendJob, { why }, { deduplication: { id: 't3-frontend' } })),
    joinNetworks: async (fix: NetworkFixData) =>
      ref(await add(queues[NETWORK], joinJob, fix, { deduplication: { id: `join-${fix.container}` } })),
    request: async (agent: string, request: Request, legacy?: string) =>
      ref(
        await add(
          queues[REQUESTS],
          requestJob,
          { agent, request, ...(legacy ? { legacy } : {}) },
          { jobId: `request-${agent}-${request.id}` },
        ),
      ),
  };
}
