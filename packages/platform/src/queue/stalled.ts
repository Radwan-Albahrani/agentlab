// A job that failed only because its worker kept going away (restarts, crashes) while it ran: said in plain words,
// retried with a fresh stall count, and, on start, retried by itself when its work can go on, as many times as it has
// attempts.
import type { Job, Queue } from 'bullmq';
import { DAY_MS } from '../utils/time.ts';

export const STALLED = 'job stalled more than allowable limit'; // BullMQ's reason
export const STALLED_SAID = 'Stopped by a restart while it ran';

const RECOVERED = 'agentlab-recovered'; // a field on the job: how many times it was retried by itself

// A failure's reason as UIs say it.
export function reasonText(reason: string | null | undefined): string | null {
  if (!reason) return null;
  return reason === STALLED ? STALLED_SAID : reason;
}

export function failedStalled(job: Job): boolean {
  return job.failedReason === STALLED;
}

// A failed job back in line; its stall count starts again (BullMQ keeps it, so one more restart would fail it again).
export async function retryFailed(queue: Queue, job: Job): Promise<void> {
  const client = await queue.backend.client;
  await client.hdel(queue.toKey(job.id ?? ''), 'stc');
  await job.retry('failed');
}

export const RECOVER_WITHIN_MS = 2 * DAY_MS; // an older failure is the owner's to retry, never ours

// On start: each job that failed only as stalled lately and whose work `resumable` says can go on is retried, again
// after each later stall, up to as many times as the job has attempts: a long run that restarts after restart goes on
// (a stall is never a try of its own), one that takes its worker down every time still ends failed. -> the ids retried.
export async function recoverStalled(
  queue: Queue,
  resumable: (job: Job) => boolean | Promise<boolean> = () => true,
  now = Date.now(),
): Promise<string[]> {
  const client = await queue.backend.client;
  const retried: string[] = [];
  for (const job of await queue.getFailed(0, -1)) {
    if (!failedStalled(job) || !job.id || now - (job.finishedOn ?? 0) > RECOVER_WITHIN_MS) continue;
    const key = queue.toKey(job.id);
    const recovered = Number(await client.hget(key, RECOVERED)); // a marker from before this count is a time: past any
    if (recovered >= (job.opts.attempts ?? 1)) continue;
    if (!(await resumable(job))) continue;
    await client.hset(key, { [RECOVERED]: recovered + 1 });
    await retryFailed(queue, job);
    retried.push(job.id);
  }
  return retried;
}
