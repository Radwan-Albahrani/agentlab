// A kind of job: its queue, name, Zod-checked data and a title for UIs. Every queue and worker in agentlab is made here,
// so every job gets the same retries, retention and stalled-job recovery.
import {
  Queue,
  UnrecoverableError,
  Worker,
  type ConnectionOptions,
  type Job,
  type JobsOptions,
  type WorkerOptions,
} from 'bullmq';
import { z } from 'zod';
import { PREFIX } from './connection.ts';
import { JOB_DEFAULTS, WORKER_DEFAULTS } from './defaults.ts';

export interface JobDef<S extends z.ZodType = z.ZodType> {
  readonly queue: string;
  readonly name: string;
  readonly schema: S;
  readonly options: JobsOptions;
  readonly title: (data: z.output<S>) => string;
}

export function defineJob<S extends z.ZodType>(def: {
  queue: string;
  name: string;
  schema: S;
  title: (data: z.output<S>) => string;
  options?: JobsOptions;
}): JobDef<S> {
  return { ...def, options: def.options ?? {} };
}

export function queueOf(name: string, connection: ConnectionOptions): Queue {
  return new Queue(name, { connection, prefix: PREFIX, defaultJobOptions: JOB_DEFAULTS });
}

// Adds a job after checking its data; `opts.jobId` makes adding the same job twice a no-op (BullMQ refuses ':' in it).
export async function add<S extends z.ZodType>(
  queue: Queue,
  def: JobDef<S>,
  data: z.input<S>,
  opts: JobsOptions = {},
): Promise<Job> {
  if (queue.name !== def.queue) throw new Error(`${def.name} belongs to queue ${def.queue}, not ${queue.name}`);
  const checked = def.schema.parse(data);
  return queue.add(def.name, checked, { ...def.options, ...opts });
}

export interface Handler {
  readonly def: JobDef;
  readonly run: (data: unknown, job: Job) => Promise<unknown>;
}

// A job kind and what runs it; its data reaches `run` already checked against its schema.
export function handle<S extends z.ZodType>(
  def: JobDef<S>,
  run: (data: z.output<S>, job: Job) => Promise<unknown>,
): Handler {
  return { def, run: (data, job) => run(data as z.output<S>, job) };
}

export function workerOf(
  queue: string,
  handlers: readonly Handler[],
  connection: ConnectionOptions,
  opts: Partial<WorkerOptions> = {},
): Worker {
  const byName = new Map(handlers.map((h) => [h.def.name, h]));
  for (const h of handlers) {
    if (h.def.queue !== queue) throw new Error(`${h.def.name} belongs to queue ${h.def.queue}, not ${queue}`);
  }
  return new Worker(
    queue,
    async (job: Job) => {
      const handler = byName.get(job.name);
      // a job nobody here knows, or data that doesn't fit, is a bug: no retry will fix it
      if (!handler) throw new UnrecoverableError(`no worker for job ${job.name} in queue ${queue}`);
      const parsed = handler.def.schema.safeParse(job.data);
      if (!parsed.success) throw new UnrecoverableError(`bad data: ${z.prettifyError(parsed.error)}`);
      return handler.run(parsed.data, job);
    },
    { connection, prefix: PREFIX, ...WORKER_DEFAULTS, ...opts },
  );
}

export function titleOf(defs: readonly JobDef[], job: Job): string {
  const def = defs.find((d) => d.name === job.name);
  const parsed = def?.schema.safeParse(job.data);
  return def && parsed?.success ? def.title(parsed.data) : job.name;
}
