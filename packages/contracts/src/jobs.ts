// A stack's background jobs as every UI sees them: each stack's API serves these calls from its own queue, and the hub
// proxies them per person. Cards are drawn from this view, never from a copy of it.
import { z } from 'zod';
import { call, Done } from './rpc.ts';

// retrying: waiting for its next try after a failed one; failed: out of tries (or not worth one), with its reason
export const JOB_STATES = ['waiting', 'delayed', 'active', 'retrying', 'failed', 'completed'] as const;
export const JobState = z.enum(JOB_STATES);
export type JobState = z.infer<typeof JobState>;

export const JobView = z.object({
  queue: z.string(),
  id: z.string(),
  name: z.string(),
  title: z.string(), // what it is, in words (the job's own, from its definition)
  state: JobState,
  attempt: z.number().int(), // tries made so far
  attempts: z.number().int(), // tries it gets
  nextTryAt: z.number().nullable(), // epoch ms, when delayed or retrying
  failedReason: z.string().nullable(), // the last try's error
  progress: z.union([z.number(), z.record(z.string(), z.unknown())]).nullable(),
  createdAt: z.number(),
  startedAt: z.number().nullable().optional(), // epoch ms its current try began
  finishedAt: z.number().nullable(),
});
export type JobView = z.infer<typeof JobView>;

const JobRef = z.object({ queue: z.string().min(1), id: z.string().min(1) });

export const jobs = {
  list: call({
    method: 'GET',
    path: '/api/jobs',
    input: z.object({ queue: z.string().optional(), state: JobState.optional() }),
    output: z.object({ jobs: z.array(JobView) }),
  }),
  retry: call({ method: 'POST', path: '/api/jobs/retry', input: JobRef, output: Done }),
  dismiss: call({ method: 'POST', path: '/api/jobs/dismiss', input: JobRef, output: Done }), // a failed job, removed
} as const;
