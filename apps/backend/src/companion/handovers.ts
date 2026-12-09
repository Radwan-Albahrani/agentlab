// Docket's reviews by the companion. The owner's agent works its Docket; when a card's pull request is ready for review
// it hands the PR over through the bridge (t3.handovers), and the companion reviews it like any other, as its GitHub
// App, then hands the verdict back (t3.handBack: done with approve | changes, its summary and link). Without a GitHub
// App, or when the review ends without publishing, it answers refused and the agent reviews in its own chat. Only
// reviews are handed over: a companion never merges as its App; merges run as the owner, in their own agent.
import { prUrl } from '@agentlab/core/pull-rules';
import { defineJob, handle } from '@agentlab/platform/queue';
import { stamp } from '@agentlab/platform/utils/time';
import { DelayedError, type Job } from 'bullmq';
import { z } from 'zod';
import { log } from '../entry/companion/config.ts';
import * as jobs from './jobs.ts';
import * as machine from './machine.ts';
import * as reviews from './reviews.ts';
import { reviewOf } from './state.ts';
import { bridgeClient as t3 } from '../features/chats/index.ts';
import * as tasks from './tasks.ts';

export const FOLLOW_EVERY = 15; // seconds between looks at a handed-over review that is still going

const Handover = z.object({
  id: z.string(),
  kind: z.enum(['review']),
  repo: z.string(),
  number: z.number().int(),
  asked: z.string().optional(), // when its review was asked for (a re-run of the job follows it, never asks again)
});
type Handover = z.output<typeof Handover>;

export const handoverJob = defineJob({
  queue: jobs.QUEUES.handovers,
  name: 'handover',
  schema: Handover,
  title: (d) => `Review ${d.repo}#${d.number} for Docket`,
  link: (d) => ({ label: `${d.repo}#${d.number}`, href: prUrl(d) }),
});

// The job id of a hand-over: its own id, without ':'.
export function jobIdOf(id: string): string {
  return `handover-${id}`.replace(/[^\w.-]/g, '-');
}

// The poll scheduler's run: one job per hand-over the agent has waiting (queueing one again is a no-op); one the run
// withdrew (its owner stopped the run) has its review stopped, settled as stopped, never failed.
export async function tick(): Promise<void> {
  for (const { state, ...item } of await t3.handovers()) {
    if (state === 'withdrawn') await withdrawn(item);
    else await jobs.enqueue(handoverJob, item, { jobId: jobIdOf(item.id) });
  }
}

// The review of a hand-over the run withdrew: dropped while it waits to start (with the job that follows it), stopped
// while it runs (its follow job then sees it stopped and ends).
export async function withdrawn(item: Handover): Promise<void> {
  const pr = `${item.repo}#${item.number}`;
  if (await reviews.unqueue(pr, 'Withdrawn: the Docket run no longer wants it')) {
    if (!jobs.queues().length) return;
    await jobs
      .queue(jobs.QUEUES.handovers)
      .remove(jobIdOf(item.id))
      .catch((error: unknown) => {
        log.warn('docket hand-over job not removed:', item.id, String(error));
      });
    return;
  }
  const [, task] = reviews.latest(pr);
  if (!task || !machine.running(task)) return;
  const why = await tasks.stopByOwner(task);
  if (why) log.warn('docket review not stopped:', item.id, why);
}

// A hand-over of a head the companion already reviewed and published: that review's verdict is handed back, and no
// new review starts. (The owner asking for one in chat or on the hub still gets it.)
export async function reviewedBefore(item: Handover): Promise<boolean> {
  const pr = `${item.repo}#${item.number}`;
  const [, task] = reviews.latest(pr);
  if (!task || reviews.queued(pr) || machine.running(task)) return false;
  const r = reviewOf(task);
  if (!r.published || r.published !== (await reviews.headOf(item.repo, item.number))) return false;
  log.info('docket hand-over of an unchanged head, its review kept:', item.id, r.published);
  await t3.handBack({ id: item.id, state: 'done', ...verdictOf(r), head: r.published });
  return true;
}

function verdictOf(r: ReturnType<typeof reviewOf>) {
  const c = r.counts;
  const changes = Boolean(c && (c.blocking || c.open_blocking));
  return { verdict: changes ? ('changes' as const) : ('approve' as const), summary: r.summary ?? '', url: r.url ?? '' };
}

// Ask for the review; -> when it was asked (the review to wait for starts then or later), or the problem.
export async function take(item: Handover): Promise<{ asked: string } | { problem: string }> {
  const asked = stamp();
  const problem = await reviews.request(item.repo, item.number);
  if (!problem) return { asked };
  if (!problem.includes('already being reviewed')) return { problem };
  const [, running] = reviews.latest(`${item.repo}#${item.number}`);
  return { asked: running && machine.running(running) ? running.start : asked }; // that review counts
}

// Hand the review's verdict back once it ended; false while it is queued or running, or only an older one ended.
export async function follow(item: Handover, asked: string): Promise<boolean> {
  const pr = `${item.repo}#${item.number}`;
  const [, task] = reviews.latest(pr);
  if (!task || reviews.queued(pr) || machine.running(task) || task.start < asked) return false;
  const r = reviewOf(task);
  if (!r.published && machine.outcome(task) === 'stopped') {
    await t3.handBack({ id: item.id, state: 'withdrawn', problem: 'the owner stopped the review' });
    return true;
  }
  if (!r.published) {
    const problem = `the review ended without publishing (${machine.outcome(task)})`;
    await t3.handBack({ id: item.id, state: 'refused', problem });
    return true;
  }
  await t3.handBack({ id: item.id, state: 'done', ...verdictOf(r), head: r.published });
  return true;
}

async function run(data: Handover, job: Job): Promise<void> {
  let asked = data.asked;
  if (!asked) {
    // a companion that never gets here leaves it to the agent after a few minutes; one the run withdrew meanwhile
    // (stopped, failed) is not reviewed at all
    if (!(await t3.takeHandover(data.id))) {
      log.info('docket hand-over no longer wanted:', data.id);
      return;
    }
    if (await reviewedBefore(data)) return;
    const took = await take(data);
    if ('problem' in took) {
      log.info('docket review refused:', data.id, took.problem);
      await t3.handBack({ id: data.id, state: 'refused', problem: took.problem.slice(0, 2000) });
      return;
    }
    asked = took.asked;
    await job.updateData({ ...data, asked });
  }
  if (await follow(data, asked)) return;
  if (jobs.queues().length && job.token) {
    // look again later, without using up a try
    await job.moveToDelayed(Date.now() + FOLLOW_EVERY * 1000, job.token);
    throw new DelayedError('the review is still going');
  }
}

jobs.register(handle(handoverJob, run));
