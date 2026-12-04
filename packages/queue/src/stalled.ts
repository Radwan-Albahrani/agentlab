// A job that failed only because its worker kept going away (restarts, crashes) while it ran: said in plain words,
// retried with a fresh stall count, and once, on start, retried by itself when its work can go on.
import type { Job, Queue } from 'bullmq';

export const STALLED = 'job stalled more than allowable limit'; // BullMQ's reason
export const STALLED_SAID = 'Stopped by a restart while it ran';

const RECOVERED = 'agentlab-recovered'; // a field on the job: retried once by itself already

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

// On start: each job that failed only as stalled and whose work `resumable` says can go on is retried, once per job.
// -> the ids retried.
export async function recoverStalled(
  queue: Queue,
  resumable: (job: Job) => boolean | Promise<boolean> = () => true,
): Promise<string[]> {
  const client = await queue.backend.client;
  const retried: string[] = [];
  for (const job of await queue.getFailed(0, -1)) {
    if (!failedStalled(job) || !job.id) continue;
    const key = queue.toKey(job.id);
    if (await client.hexists(key, RECOVERED)) continue;
    if (!(await resumable(job))) continue;
    await client.hset(key, RECOVERED, String(Date.now()));
    await retryFailed(queue, job);
    retried.push(job.id);
  }
  return retried;
}
