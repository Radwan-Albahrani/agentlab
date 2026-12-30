// The reviews queue's jobs, as the rest of the review code reads and queues them: what a review's job says, the ids and data
// of its jobs, and queueing one (in a running batch, a child of the batch's job).
import { addFlow } from '@agentlab/platform/queue/flow';
import { nextTry, reasonText, stateOf } from '@agentlab/platform/queue';
import { errorText } from '@agentlab/platform/utils/text';
import type { Job, Queue } from 'bullmq';
import type { z } from 'zod';
import type { Origin, ReviewBatch, ReviewEntry } from './shapes.ts';
import { batchJob, BatchData, reviewJob, ReviewData, REVIEWS_QUEUE } from '@/features/reviews/jobs.ts';
import { batch, endedBatches, notStarted, run } from './batch.ts';
import { jobs, log } from './host.ts';
import type { Queued } from './read.ts';

// --- what a review's job says -------------------------------------------------------------------------------------

export type JobLook = 'waiting' | 'active' | 'retrying' | 'failed' | 'completed' | 'gone';

export interface JobState {
  state: JobLook;
  ahead: number; // reviews waiting before it
  nextTryAt: number | null; // epoch ms, while retrying
  reason: string; // its last failure
}

export function onQueue(): boolean {
  return jobs.queues().length > 0;
}

export function reviewsQueue(): Queue {
  return jobs.queue(REVIEWS_QUEUE);
}

// A review job's state, read from the queue (inline, in tests: from the runs so far, waiting until it ran).
export async function jobState(e: ReviewEntry): Promise<JobState> {
  const id = e.job ?? '';
  if (!onQueue()) {
    const ran = jobs.inlineRuns().find((r) => r.id === id);
    if (ran) return { state: ran.error ? 'failed' : 'completed', ahead: 0, nextTryAt: null, reason: ran.error };
    const before = run().slice(0, run().indexOf(e));
    const aside = stepsAside();
    const ahead = before.filter(
      (x) => notStarted(x) && !aside.has(x.job ?? '') && !jobs.inlineRuns().some((r) => r.id === x.job),
    );
    return { state: id ? 'waiting' : 'gone', ahead: ahead.length, nextTryAt: null, reason: '' };
  }
  const q = reviewsQueue();
  const job = id ? await q.getJob(id) : undefined;
  if (!job) return { state: 'gone', ahead: 0, nextTryAt: null, reason: '' };
  const bull = await job.getState();
  const reason = reasonText(job.failedReason) ?? '';
  const state = stateOf(bull, job.attemptsMade);
  if (state === 'active' || state === 'failed' || state === 'completed')
    return { state, ahead: 0, nextTryAt: null, reason };
  const ahead = await aheadOf(q, job);
  if (state === 'delayed' || state === 'retrying') {
    const at = await nextTry(q, id);
    return { state: state === 'retrying' ? 'retrying' : 'waiting', ahead, nextTryAt: at, reason };
  }
  return { state: 'waiting', ahead, nextTryAt: null, reason };
}

// Whether a review's job is still there, without working out where it stands in line.
export async function hasJob(e: ReviewEntry): Promise<boolean> {
  if (!onQueue()) return (await jobState(e)).state !== 'gone';
  return Boolean(e.job && (await reviewsQueue().getJob(e.job)));
}

// The jobs of the stack tops that wait for their layers: asked earlier or not, they run after them.
function stepsAside(): Set<string> {
  return new Set(
    run()
      .filter((e) => e.wait?.why === 'stack_layers')
      .map((e) => e.job ?? ''),
  );
}

// The batch's waiting reviews in the order they will run: chats held over "Reviews at a time" go on first (slots.ts),
// then the jobs not started by their priority, a stack's top after its layers. The same order as aheadOf, from the state.
export function lineUp(): ReviewEntry[] {
  const held = run().filter((e) => e.task && e.state === 'waiting' && e.wait?.why === 'slot');
  const last = (e: ReviewEntry): number => (e.wait?.why === 'stack_layers' ? 1 : 0);
  const place = (e: ReviewEntry): number => e.order ?? Number.MAX_SAFE_INTEGER;
  const next = run()
    .filter((e) => notStarted(e))
    .toSorted((a, b) => last(a) - last(b) || place(a) - place(b));
  return [...held, ...next];
}

// Start a held review's job now rather than at its own next look.
export async function promote(e: ReviewEntry): Promise<void> {
  if (!onQueue() || !e.job) return;
  const job = await reviewsQueue().getJob(e.job);
  if (job && (await job.isDelayed())) await job.promote();
}

// The reviews not started that run before this one: those asked before it, a held one included (a stack's top waiting
// for its layers aside).
async function aheadOf(q: Queue, job: Job): Promise<number> {
  const line = await q.getJobs(['waiting', 'prioritized', 'delayed'], 0, -1);
  const aside = stepsAside();
  const place = (j: Job) => [j.opts.priority ?? 0, j.timestamp] as const;
  const [order, at] = place(job);
  return line.filter((j) => {
    if (j.name !== reviewJob.name || j.id === job.id || (j.data as { task?: string }).task) return false;
    if (aside.has(j.id ?? '')) return false;
    const [other, then] = place(j);
    return other < order || (other === order && then < at);
  }).length;
}

// Its place in line: the order it was asked in, which a hold keeps (BullMQ runs the lowest first).
function orderOf(e: ReviewEntry): number {
  const all = [batch(), ...endedBatches()].flatMap((b) => b?.prs ?? []);
  e.order ??= 1 + Math.max(0, ...all.map((x) => x.order ?? 0));
  return e.order;
}

// A job id from a review's request: one per asking message (else per `at`: the hub's request time), never ':'.
export function jobIdFor(item: Queued, at = String(Date.now())): string {
  return `review-${item.repo}-${item.number}-${item.origin?.trigger_ts ?? at}`.replace(/[^\w.-]/g, '-');
}

// The batch job's id: from the first review job of the batch.
export function batchIdOf(b: ReviewBatch): string {
  const first = (b.prs ?? []).find((e) => e.job)?.job ?? `old-${b.card ?? 'card'}`;
  return `batch-${first}`.replace(/[^\w.-]/g, '-');
}

export function dataOf(e: ReviewEntry, origin: Origin | null): z.input<typeof ReviewData> {
  const id = e.id ?? '';
  const at = id.lastIndexOf('#');
  return { id, repo: id.slice(0, at), number: Number(id.slice(at + 1)), origin };
}

export const origins = new Map<string, Origin | null>(); // job id -> where its review was asked, until the job is queued

// Queue the entry's review job: in a running batch, a child of the batch's job.
export async function enqueue(e: ReviewEntry): Promise<void> {
  const id = e.job ?? '';
  const data = dataOf(e, origins.get(id) ?? null);
  origins.delete(id);
  const b = batch();
  const opts = { jobId: id, ignoreDependencyOnFailure: true, priority: orderOf(e) };
  if (!onQueue() || !b) {
    await jobs.enqueue(reviewJob, data, opts);
    return;
  }
  const q = reviewsQueue();
  const parent = batchIdOf(b);
  if ((b.prs ?? []).find((x) => x.job) === e) {
    await addFlow(q.opts.connection, {
      name: batchJob.name,
      queueName: q.name,
      data: BatchData.parse({ first: id }),
      opts: { ...batchJob.options, jobId: parent },
      children: [
        {
          name: reviewJob.name,
          queueName: q.name,
          data: ReviewData.parse(data),
          opts: { ...reviewJob.options, ...opts },
        },
      ],
    });
    return;
  }
  try {
    await jobs.enqueue(reviewJob, data, { ...opts, parent: { id: parent, queue: q.qualifiedName } });
  } catch (error) {
    log.warn(`${id}: not in its batch's flow (${errorText(error)})`); // a batch from before the flows
    await jobs.enqueue(reviewJob, data, opts);
  }
}

// The batch's end: once every review in it ended, its report job runs (queued again, it is a no-op).
export async function enqueueBatchEnd(b: ReviewBatch): Promise<void> {
  await jobs.enqueue(batchJob, { first: batchIdOf(b) }, { jobId: batchIdOf(b) });
}
