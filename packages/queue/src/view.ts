// A job as UIs see it (contracts' JobView), read live from the queue: cards never keep a copy of a job's state.
import type { JobState, JobView } from '@agentlab/contracts/jobs';
import type { Job, Queue } from 'bullmq';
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

export async function viewOf(queue: Queue, job: Job, title: string): Promise<JobView> {
  const id = job.id ?? '';
  const state = stateOf(await job.getState(), job.attemptsMade);
  return {
    queue: queue.name,
    id,
    name: job.name,
    title,
    state,
    attempt: job.attemptsMade,
    attempts: job.opts.attempts ?? 1,
    nextTryAt: state === 'delayed' || state === 'retrying' ? await nextTry(queue, id) : null,
    failedReason: reasonText(job.failedReason),
    progress: progressOf(job.progress),
    createdAt: job.timestamp,
    startedAt: job.processedOn ?? null,
    finishedAt: job.finishedOn ?? null,
  };
}
