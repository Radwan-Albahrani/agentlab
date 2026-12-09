// The reviews queue for the inline suites: review jobs wait here, FIFO, and start as BullMQ's global concurrency would
// let them (while fewer review chats run than "Reviews at a time"); every other job runs inline as usual. The queue's
// own behaviour (retries, concurrency, the batch flow, a stalled job) is tested on a real Valkey: reviews-queue.test.ts.
import { spyOn } from 'bun:test';
import type { JobDef } from '@agentlab/platform/queue';
import type { JobsOptions } from 'bullmq';
import * as config from '#backend/src/entry/companion/config.ts';
import * as jobs from '#backend/src/companion/jobs.ts';
import { settled } from '#backend/src/companion/later.ts';
import * as machine from '#backend/src/companion/machine.ts';
import { reviewJob, reviewing as reviews } from '#backend/src/features/reviews/index.ts';
import { reviewOf, state } from '#backend/src/companion/state.ts';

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
    for (let next = held.at(0); next && busy() < config.reviewSlots(); next = held.at(0)) {
      held.shift();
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
