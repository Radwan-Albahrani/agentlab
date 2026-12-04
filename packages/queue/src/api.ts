// The jobs API (contracts' `jobs`) over a stack's queues, as plain calls: its server serves them (fastify.ts), and the
// hub calls its own in-process. A control that does not apply throws Refused, a job or queue not there Refused 404.
import type { Client } from '@agentlab/contracts';
import type { jobs, JobView } from '@agentlab/contracts/jobs';
import type { Job, Queue } from 'bullmq';
import {
  act,
  auditOf,
  dismissJob,
  pauseQueue,
  pauseSchedule,
  Refused,
  resumeSchedule,
  retryJob,
  runSchedule,
  schedulesOf,
} from './control.ts';
import { titleOf, type JobDef } from './jobs.ts';
import { listJobs, oneJob, viewOf } from './view.ts';

export type JobsApi = Client<typeof jobs>;

export function jobsApi(queues: readonly Queue[], defs: readonly JobDef[]): JobsApi {
  const title = (job: Job): string => titleOf(defs, job);
  const view = (queue: Queue) => (job: Job) => viewOf(queue, job, title(job));
  const named = (name: string): Queue => {
    const queue = queues.find((q) => q.name === name);
    if (!queue) throw new Refused(`no queue ${name}`, 404);
    return queue;
  };
  return {
    list: async (input) => {
      const out: JobView[] = [];
      for (const queue of queues.filter((q) => !input.queue || q.name === input.queue)) {
        out.push(...(await listJobs(queue, title, input.state)));
      }
      return { jobs: out };
    },
    get: async (input) => {
      const got = await oneJob(named(input.queue), input.id, title);
      if (!got) throw new Refused('That job is gone.', 404);
      return got;
    },
    queues: async () => ({
      queues: await Promise.all(
        queues.map(async (q) => ({
          name: q.name,
          paused: await q.isPaused(),
          counts: await q.getJobCounts('waiting', 'prioritized', 'delayed', 'active', 'failed', 'completed'),
          audit: await auditOf(q, null, 20),
        })),
      ),
      schedules: (await Promise.all(queues.map((q) => schedulesOf(q)))).flat(),
    }),
    act: async (input) => {
      const queue = named(input.queue);
      await act(queue, input.id, input.action, input.by, view(queue));
      return { ok: true as const };
    },
    bulk: async (input) => {
      const results = [];
      for (const ref of input.jobs) {
        try {
          const queue = named(ref.queue);
          await act(queue, ref.id, input.action, input.by, view(queue));
          results.push({ ...ref, ok: true });
        } catch (error) {
          results.push({ ...ref, ok: false, error: error instanceof Error ? error.message : String(error) });
        }
      }
      return { results };
    },
    queue: async (input) => {
      await pauseQueue(named(input.queue), input.action === 'pause', input.by);
      return { ok: true as const };
    },
    schedule: async (input) => {
      const queue = named(input.queue);
      if (input.action === 'pause') await pauseSchedule(queue, input.name, input.by);
      else if (input.action === 'resume') await resumeSchedule(queue, input.name, input.by);
      else await runSchedule(queue, input.name, input.by);
      return { ok: true as const };
    },
    retry: async (input) => {
      await retryJob(named(input.queue), input.id, input.by ?? 'the hub');
      return { ok: true as const };
    },
    dismiss: async (input) => {
      await dismissJob(named(input.queue), input.id, input.by ?? 'the hub');
      return { ok: true as const };
    },
  };
}
