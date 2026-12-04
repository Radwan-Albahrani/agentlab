// A kind of job: its queue, name, Zod-checked data and a title for UIs. Every queue and worker in agentlab is made here,
// so every job gets the same retries, retention and stalled-job recovery, and every worker the same stop: its jobs go
// back in line to carry on after the restart instead of being left to stall.
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  DelayedError,
  Queue,
  UnrecoverableError,
  WaitingError,
  Worker,
  type ConnectionOptions,
  type Job,
  type JobsOptions,
  type WorkerOptions,
} from 'bullmq';
import { z } from 'zod';
import { PREFIX } from './connection.ts';
import { JOB_DEFAULTS, RELEASE_AFTER_MS, WORKER_DEFAULTS } from './defaults.ts';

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

// --- a job's run and its worker's stop -------------------------------------------------------------------------------

interface Running {
  job: Job;
  token: string;
  stopping: AbortSignal;
}

const running = new AsyncLocalStorage<Running>();
const stoppers = new WeakMap<Worker, AbortController>();

// A job let go because its worker stops: it goes back to waiting, to carry on where it left off after the restart.
export class ReleasedError extends Error {
  constructor() {
    super('its worker stopped');
    this.name = 'ReleasedError';
  }
}

// Waits `ms`; in a job whose worker stops meanwhile, lets the job go at once (ReleasedError). Long waits in a job use
// this, so a restart never leaves the job to stall.
export async function idle(ms: number): Promise<void> {
  const run = running.getStore();
  if (!run) {
    await Bun.sleep(ms);
    return;
  }
  const { stopping } = run;
  if (stopping.aborted) throw new ReleasedError();
  const stopped = await new Promise<boolean>((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      stopping.removeEventListener('abort', done);
      resolve(stopping.aborted);
    };
    const timer = setTimeout(done, ms);
    stopping.addEventListener('abort', done, { once: true });
  });
  if (stopped) throw new ReleasedError();
}

// In a job: runs it again at `at` (epoch ms) with its data and tries kept, its worker's slot free meanwhile; for a wait
// on something outside it (a usage limit, an owner's answer). It never returns there: the job runs again from the
// top, so what it did before must be in its data. Outside a worker (tests, inline runs) it returns at once.
export async function delayUntil(at: number, why: string): Promise<void> {
  const run = running.getStore();
  if (!run) return;
  await run.job.moveToDelayed(Math.ceil(Math.max(at, Date.now())), run.token);
  throw new DelayedError(why);
}

// Once the worker started stopping and `ms` passed: a job still running is let go.
function releaseAfter(stopping: AbortSignal, ms: number): { gone: Promise<never>; clear: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let start = (): void => undefined;
  const gone = new Promise<never>((_resolve, reject) => {
    start = () => {
      timer = setTimeout(() => {
        reject(new ReleasedError());
      }, ms);
    };
    if (stopping.aborted) start();
    else stopping.addEventListener('abort', start, { once: true });
  });
  gone.catch(() => undefined);
  return {
    gone,
    clear: () => {
      clearTimeout(timer);
      stopping.removeEventListener('abort', start);
    },
  };
}

export function workerOf(
  queue: string,
  handlers: readonly Handler[],
  connection: ConnectionOptions,
  opts: Partial<WorkerOptions> = {},
  releaseAfterMs = RELEASE_AFTER_MS,
): Worker {
  const byName = new Map(handlers.map((h) => [h.def.name, h]));
  for (const h of handlers) {
    if (h.def.queue !== queue) throw new Error(`${h.def.name} belongs to queue ${h.def.queue}, not ${queue}`);
  }
  const stop = new AbortController();
  const worker = new Worker(
    queue,
    async (job: Job, token?: string) => {
      const handler = byName.get(job.name);
      // a job nobody here knows, or data that doesn't fit, is a bug: no retry will fix it
      if (!handler) throw new UnrecoverableError(`no worker for job ${job.name} in queue ${queue}`);
      const parsed = handler.def.schema.safeParse(job.data);
      if (!parsed.success) throw new UnrecoverableError(`bad data: ${z.prettifyError(parsed.error)}`);
      if (!token) return handler.run(parsed.data, job);
      const work = running.run({ job, token, stopping: stop.signal }, () => handler.run(parsed.data, job));
      const release = releaseAfter(stop.signal, releaseAfterMs);
      try {
        return await Promise.race([work, release.gone]);
      } catch (error) {
        if (!(error instanceof ReleasedError)) throw error;
        work.catch(() => undefined); // it may still end; the job is back in line either way
        await job.moveToWait(token); // not a stall: neither a try nor a stall is counted
        throw new WaitingError();
      } finally {
        release.clear();
      }
    },
    { connection, prefix: PREFIX, ...WORKER_DEFAULTS, ...opts },
  );
  stoppers.set(worker, stop);
  return worker;
}

// A planned stop (SIGTERM): the workers take no more jobs, and each running job ends or, after RELEASE_AFTER_MS (at
// once while it waits in `idle`), goes back to waiting; the restart picks it up again without counting a stall.
export async function stopWorkers(workers: readonly Worker[]): Promise<void> {
  for (const w of workers) stoppers.get(w)?.abort();
  await Promise.all(workers.map((w) => w.close()));
}

export function titleOf(defs: readonly JobDef[], job: Job): string {
  const def = defs.find((d) => d.name === job.name);
  const parsed = def?.schema.safeParse(job.data);
  return def && parsed?.success ? def.title(parsed.data) : job.name;
}
