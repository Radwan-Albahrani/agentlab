// The jobs API every stack serves (contracts' `jobs`): its jobs as UIs see them, and the controls on its jobs, queues
// and schedules. Who may call it is the app's decision (it registers this under its own auth); `by` is who the caller
// says asked, for the record.
import { jobs, type JobView } from '@agentlab/contracts/jobs';
import { refuse, serve } from '@agentlab/contracts/fastify';
import type { FastifyInstance } from 'fastify';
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

function queueNamed(queues: readonly Queue[], name: string): Queue {
  const queue = queues.find((q) => q.name === name);
  if (!queue) throw refuse(404, `no queue ${name}`);
  return queue;
}

async function said<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Refused) throw refuse(error.status, error.message);
    throw error;
  }
}

export function serveJobs(app: FastifyInstance, queues: readonly Queue[], defs: readonly JobDef[]): void {
  const title = (job: Job): string => titleOf(defs, job);
  const view = (queue: Queue) => (job: Job) => viewOf(queue, job, title(job));
  serve(app, jobs.list, async (input) => {
    const out: JobView[] = [];
    for (const queue of queues.filter((q) => !input.queue || q.name === input.queue)) {
      out.push(...(await listJobs(queue, title, input.state)));
    }
    return { jobs: out };
  });
  serve(app, jobs.get, async (input) => {
    const got = await oneJob(queueNamed(queues, input.queue), input.id, title);
    if (!got) throw refuse(404, 'That job is gone.');
    return got;
  });
  serve(app, jobs.queues, async () => ({
    queues: await Promise.all(
      queues.map(async (q) => ({
        name: q.name,
        paused: await q.isPaused(),
        counts: await q.getJobCounts('waiting', 'prioritized', 'delayed', 'active', 'failed', 'completed'),
        audit: await auditOf(q, null, 20),
      })),
    ),
    schedules: (await Promise.all(queues.map((q) => schedulesOf(q)))).flat(),
  }));
  serve(app, jobs.act, async (input) => {
    const queue = queueNamed(queues, input.queue);
    await said(() => act(queue, input.id, input.action, input.by, view(queue)));
    return { ok: true as const };
  });
  serve(app, jobs.bulk, async (input) => {
    const results = [];
    for (const ref of input.jobs) {
      const queue = queues.find((q) => q.name === ref.queue);
      try {
        if (!queue) throw new Refused(`no queue ${ref.queue}`, 404);
        await act(queue, ref.id, input.action, input.by, view(queue));
        results.push({ ...ref, ok: true });
      } catch (error) {
        results.push({ ...ref, ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return { results };
  });
  serve(app, jobs.queue, async (input) => {
    await pauseQueue(queueNamed(queues, input.queue), input.action === 'pause', input.by);
    return { ok: true as const };
  });
  serve(app, jobs.schedule, async (input) => {
    const queue = queueNamed(queues, input.queue);
    await said(async () => {
      if (input.action === 'pause') await pauseSchedule(queue, input.name, input.by);
      else if (input.action === 'resume') await resumeSchedule(queue, input.name, input.by);
      else await runSchedule(queue, input.name, input.by);
    });
    return { ok: true as const };
  });
  serve(app, jobs.retry, async (input) => {
    await said(() => retryJob(queueNamed(queues, input.queue), input.id, input.by ?? 'the hub'));
    return { ok: true as const };
  });
  serve(app, jobs.dismiss, async (input) => {
    await said(() => dismissJob(queueNamed(queues, input.queue), input.id, input.by ?? 'the hub'));
    return { ok: true as const };
  });
}
