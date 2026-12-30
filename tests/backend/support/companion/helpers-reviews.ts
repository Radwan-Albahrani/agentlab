// The reviews queue for the inline suites: review jobs wait here, FIFO, and start as BullMQ's global concurrency would
// let them (while fewer review chats run than "Reviews at a time"); every other job runs inline as usual. The queue's
// own behaviour (retries, concurrency, the batch flow, a stalled job) is tested on a real Valkey: reviews-queue.test.ts.
import { spyOn } from 'bun:test';
import type { JobDef } from '@agentlab/platform/queue';
import type { JobsOptions } from 'bullmq';
import { config } from '#tests/backend/support/companion/env.ts';
import { reviewJob, reviewing as reviews, type Origin } from '#backend/src/features/reviews/index.ts';
import { layersToCome } from '#backend/src/features/reviews/utils/stack-order.ts';
import { jobs, machine, reviewOf, settled, state } from '#backend/src/features/tasks/index.ts';

export interface Held {
  def: JobDef;
  data: unknown;
  opts: JobsOptions;
}

export interface ReviewQueue {
  held: Held[];
  release(): Promise<void>; // start what the slots allow
  poll(): Promise<void>; // one pass: starts, reviews.tick, starts
}

// Ask for a review of repo#number the way a chat message (origin given) or the agent (none) does; the problem it was
// turned down with, '' when it was taken.
export async function askReview(repo: string, number: number, origin: Origin | null = null): Promise<string> {
  const asked = await reviews.request({
    pr: { repo, number },
    by: origin?.by ?? null,
    via: origin ? 'chat' : 'agent',
    origin,
    approvedBy: origin?.approved_by ?? null,
  });
  return reviews.problemOf(asked);
}

function busy(): number {
  return Object.values(state.tasks).filter((t) => reviewOf(t).id && machine.running(t)).length;
}

export function holdReviews(): ReviewQueue {
  const real = jobs.enqueue;
  const held: Held[] = [];
  spyOn(jobs, 'enqueue').mockImplementation((def, data, opts) => {
    if (def.name !== reviewJob.name) return real(def, data, opts);
    const o = opts ?? {};
    if (!held.some((h) => h.opts.jobId === o.jobId)) held.push({ def, data, opts: o });
    return Promise.resolve(o.jobId ?? '');
  });
  const release = async (): Promise<void> => {
    // a job of a PR whose earlier review still runs waits, as runReview makes it wait on the real queue; so does a
    // stack's top with a layer still to come
    const ready = async (h: Held): Promise<boolean> => {
      const { id } = h.data as { id: string };
      if (Object.values(state.tasks).some((t) => reviewOf(t).id === id && machine.running(t))) return false;
      const e = state.review_batch?.prs?.find((x) => x.job === h.opts.jobId);
      return !e || !(await layersToCome(e));
    };
    const first = async (): Promise<Held | undefined> => {
      for (const h of held) if (await ready(h)) return h;
      return undefined;
    };
    for (let next = await first(); next && busy() < config.reviewSlots(); next = await first()) {
      held.splice(held.indexOf(next), 1);
      await real(next.def, next.data as never, next.opts);
      await settled();
    }
  };
  return {
    held,
    release,
    poll: async () => {
      await release();
      await reviews.tick();
      await release();
      await settled();
    },
  };
}
