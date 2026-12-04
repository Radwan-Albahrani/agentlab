// The jobs API every stack serves (contracts' `jobs`): list its jobs as UIs see them, retry or dismiss a failed one.
// Who may call it is the app's decision (it registers this under its own auth).
import { jobs, type JobState, type JobView } from '@agentlab/contracts/jobs';
import { refuse, serve } from '@agentlab/contracts/fastify';
import type { FastifyInstance } from 'fastify';
import type { JobType, Queue } from 'bullmq';
import { titleOf, type JobDef } from './jobs.ts';
import { retryFailed } from './stalled.ts';
import { viewOf } from './view.ts';

const LIMIT = 200; // per queue and state: a UI shows the latest, never thousands
const BULL: Record<JobState, JobType[]> = {
  waiting: ['waiting', 'prioritized', 'waiting-children'],
  delayed: ['delayed'],
  retrying: ['delayed'],
  active: ['active'],
  failed: ['failed'],
  completed: ['completed'],
};
const ALL: JobType[] = ['waiting', 'prioritized', 'waiting-children', 'delayed', 'active', 'failed', 'completed'];

async function failedJob(queues: readonly Queue[], queueName: string, id: string) {
  const queue = queues.find((q) => q.name === queueName);
  const job = await queue?.getJob(id);
  if (!queue || !job) throw refuse(404, `no job ${id} in ${queueName}`);
  if (!(await job.isFailed())) throw refuse(409, 'only a failed job can be retried or dismissed');
  return { queue, job };
}

export function serveJobs(app: FastifyInstance, queues: readonly Queue[], defs: readonly JobDef[]): void {
  serve(app, jobs.list, async (input) => {
    const out: JobView[] = [];
    for (const queue of queues.filter((q) => !input.queue || q.name === input.queue)) {
      for (const job of await queue.getJobs(input.state ? BULL[input.state] : ALL, 0, LIMIT - 1)) {
        out.push(await viewOf(queue, job, titleOf(defs, job)));
      }
    }
    return { jobs: input.state ? out.filter((v) => v.state === input.state) : out };
  });
  serve(app, jobs.retry, async (input) => {
    const { queue, job } = await failedJob(queues, input.queue, input.id);
    await retryFailed(queue, job);
    return { ok: true as const };
  });
  serve(app, jobs.dismiss, async (input) => {
    await (await failedJob(queues, input.queue, input.id)).job.remove();
    return { ok: true as const };
  });
}
