// A job as UIs see it (contracts' JobView), read live from the queue: cards never keep a copy of a job's state.
import type { JobState, JobView } from '@agentlab/contracts/jobs';
import type { Job, JobType, Queue } from 'bullmq';
import { auditOf, cancelledJob, cancelledJobs, pausedJob, pausedJobs, type Cancelled, type Paused } from './control.ts';
import { reasonText } from './stalled.ts';

// BullMQ's state -> ours: 'retrying' is a delayed job with a failed try behind it.
export function stateOf(bull: string, attemptsMade: number): JobState {
  switch (bull) {
    case 'active':
    case 'failed':
    case 'completed':
      return bull;
    case 'delayed':
      return attemptsMade > 0 ? 'retrying' : 'delayed';
    default:
      return 'waiting'; // waiting, prioritized, waiting-children, and a job between lists
  }
}

// When a delayed job runs next: its score in the delayed set (BullMQ keeps time * 0x1000 + a counter).
async function nextTry(queue: Queue, id: string): Promise<number | null> {
  const client = await queue.backend.client;
  const score = await client.zscore(queue.keys.delayed ?? '', id);
  return score === null ? null : Math.floor(Number(score) / 0x1000);
}

function progressOf(progress: unknown): JobView['progress'] {
  if (typeof progress === 'number') return progress;
  if (typeof progress === 'object' && progress !== null) return progress as Record<string, unknown>;
  return null;
}

// What a person did to the job, when the caller read it already (a listing reads all at once).
export interface Marks {
  cancelled?: Cancelled | undefined;
  paused?: Paused | undefined;
}

export async function viewOf(
  queue: Queue,
  read: Job,
  title: string,
  marks?: Marks,
  withAudit = false,
): Promise<JobView> {
  const id = read.id ?? '';
  const bull = await read.getState();
  // it ended after its fields were read: read them again, so its state and its reason agree
  const job =
    (bull === 'failed' || bull === 'completed') && !read.finishedOn ? ((await queue.getJob(id)) ?? read) : read;
  const { cancelled, paused } = marks ?? {
    cancelled: await cancelledJob(queue, id),
    paused: await pausedJob(queue, id),
  };
  let state = stateOf(bull, job.attemptsMade);
  if (cancelled) state = 'cancelled';
  else if (paused && (state === 'waiting' || state === 'delayed' || state === 'retrying')) state = 'paused';
  const audit = withAudit || state === 'delayed' || state === 'retrying' ? await auditOf(queue, id) : [];
  const last = audit.at(-1); // a wait is said while nothing else happened to the job since
  const why =
    state === 'paused'
      ? `paused by ${paused?.by ?? 'a person'}`
      : state === 'delayed' && last?.what === 'Waiting'
        ? (last.why ?? null)
        : null;
  return {
    queue: queue.name,
    id,
    name: job.name,
    title,
    state,
    attempt: job.attemptsMade,
    attempts: job.opts.attempts ?? 1,
    nextTryAt: state === 'delayed' || state === 'retrying' ? await nextTry(queue, id) : null,
    failedReason: cancelled ? `Cancelled by ${cancelled.by}` : reasonText(job.failedReason),
    progress: progressOf(job.progress),
    createdAt: job.timestamp,
    startedAt: job.processedOn ?? null,
    finishedAt: cancelled ? cancelled.at : (job.finishedOn ?? null),
    why,
    ...(withAudit ? { audit } : {}),
  };
}

// A cancelled job whose job has gone (cancelled in line, or removed once it stopped): its record.
export function cancelledView(queue: Queue, id: string, c: Cancelled): JobView {
  return {
    ...c.view,
    queue: queue.name,
    id,
    state: 'cancelled',
    nextTryAt: null,
    failedReason: `Cancelled by ${c.by}`,
    finishedAt: c.at,
    why: null,
  };
}

export const LIMIT = 200; // per queue and state: a UI shows the latest, never thousands
const BULL: Record<JobState, JobType[]> = {
  waiting: ['waiting', 'prioritized', 'waiting-children'],
  paused: ['waiting', 'prioritized', 'delayed'],
  delayed: ['delayed'],
  retrying: ['delayed'],
  active: ['active'],
  failed: ['failed'],
  cancelled: ['failed', 'active'],
  completed: ['completed'],
};
const ALL: JobType[] = ['waiting', 'prioritized', 'waiting-children', 'delayed', 'active', 'failed', 'completed'];

// A queue's jobs as UIs see them (only those in `state`), cancelled ones that have gone included.
export async function listJobs(queue: Queue, titleOf: (job: Job) => string, state?: JobState): Promise<JobView[]> {
  const [cancelled, paused] = await Promise.all([cancelledJobs(queue), pausedJobs(queue)]);
  const out: JobView[] = [];
  const seen = new Set<string>();
  for (const job of await queue.getJobs(state ? BULL[state] : ALL, 0, LIMIT - 1)) {
    const id = job.id ?? '';
    if (seen.has(id)) continue; // a job that moved between lists while they were read
    seen.add(id);
    out.push(await viewOf(queue, job, titleOf(job), { cancelled: cancelled.get(id), paused: paused.get(id) }));
  }
  if (!state || state === 'cancelled') {
    for (const [id, c] of cancelled) if (!seen.has(id)) out.push(cancelledView(queue, id, c));
  }
  return state ? out.filter((v) => v.state === state) : out;
}

// One job with its whole record and log; a cancelled one that has gone, from its record.
export async function oneJob(
  queue: Queue,
  id: string,
  titleOf: (job: Job) => string,
): Promise<{ job: JobView; log: string[] } | undefined> {
  const job = await queue.getJob(id);
  if (!job) {
    const c = await cancelledJob(queue, id);
    return c ? { job: { ...cancelledView(queue, id, c), audit: await auditOf(queue, id) }, log: [] } : undefined;
  }
  const { logs } = await queue.getJobLogs(id, -100, -1);
  return { job: await viewOf(queue, job, titleOf(job), undefined, true), log: logs };
}
