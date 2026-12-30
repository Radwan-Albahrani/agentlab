// A build run as a job of the host queue: what it holds, and how its handler's end is told to the queue.
import { BUILDS_QUEUE } from '@agentlab/core/build-runs';
import { CancelledError, defineJob } from '@agentlab/platform/queue';
import { UnrecoverableError } from 'bullmq';
import { z } from 'zod';

const Spec = z.object({
  image: z.string(),
  user: z.string(),
  runtime: z.string(),
  hostname: z.string(),
  binds: z.array(z.object({ source: z.string(), target: z.string(), ro: z.boolean() })),
});

export const buildRunJob = defineJob({
  queue: BUILDS_QUEUE,
  name: 'build-run',
  schema: z.object({
    agent: z.string(),
    name: z.string(),
    command: z.array(z.string()),
    cwd: z.string(),
    memoryMb: z.number(),
    key: z.string().optional(),
    file: z.string().optional(),
    spec: Spec.optional(),
    boot: z.string().optional(), // set while a try runs: the boot it started in
    tries: z.number().default(0),
    why: z.string().default(''),
    startedMs: z.number().optional(),
  }),
  title: (d) => `Build ${d.name}`,
  // only for a host that could not say (docker down): the command's own end fails the job at once
  options: { attempts: 10, backoff: { type: 'exponential', delay: 5000 } },
});
export type BuildRunData = z.output<typeof buildRunJob.schema>;

export interface RunEnv {
  pollMs?: number;
  boot?: () => string;
  cgroups?: string;
  cpus?: number;
}

export interface Outcome {
  exit: number;
  note: string;
}

// The job's result, or its failure: a command that ended is never run again by the queue.
export function settled({ exit, note }: Outcome): { exit: number } {
  if (exit !== 0) throw new UnrecoverableError(note || `exit ${exit}`);
  return { exit };
}

// `work`, with `after` run before a cancel goes on to the queue.
export async function onCancel<T>(work: () => Promise<T>, after: (why: string) => Promise<void>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof CancelledError) await after(error.message);
    throw error;
  }
}
