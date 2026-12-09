// The companion's background work on its own queue (Valkey beside it, no network, a socket in /queue): each module
// defines its jobs with defineJob and registers what runs them; main.ts starts one worker per queue. Tests run jobs
// inline (useInline) unless they test the queue itself on a real Valkey (useQueues with AGENTLAB_TEST_QUEUE).
import { add, queueOf, workerOf, type Handler, type JobDef } from '@agentlab/platform/queue';
import type { ConnectionOptions, Job, JobsOptions, Queue, Worker, WorkerOptions } from 'bullmq';
import type { z } from 'zod';
import { log } from '../entry/companion/config.ts';
import { touched } from './flush.ts';
import { away } from './later.ts';
import { errorText } from '@agentlab/platform/utils/text';

export const QUEUES = {
  turns: 'turns', // a message to T3 for a task: start its chat or send to it
  reviews: 'reviews', // PR reviews and review batches (a flow); global concurrency = "Reviews at a time"
  outbox: 'outbox', // one item of an agent's send.json
  handovers: 'handovers', // a Docket card's PR handed over by the agent
  asks: 'asks', // what the hub asks (contracts' hubCompanion.ask)
  poll: 'poll', // the periodic schedulers
} as const;
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

const handlers = new Map<string, Handler>();

// What runs a kind of job; every module registers its own at import.
export function register(...hs: Handler[]): void {
  for (const h of hs) {
    if (handlers.has(h.def.name)) throw new Error(`job ${h.def.name} is registered twice`);
    handlers.set(h.def.name, h);
  }
}

export function registered(): Handler[] {
  return [...handlers.values()];
}

export function defs(): JobDef[] {
  return registered().map((h) => h.def);
}

// --- where jobs go ------------------------------------------------------------------------------------------------

export interface InlineRun {
  name: string;
  id: string;
  data: unknown;
  error: string; // '' when it ran through
}

type Mode =
  | { kind: 'queue'; connection: ConnectionOptions; queues: Map<string, Queue>; suffix: string }
  | { kind: 'inline'; runs: InlineRun[]; ids: Set<string> };

let mode: Mode = { kind: 'inline', runs: [], ids: new Set() };

// The stack's Valkey: jobs are added there and run by startWorkers. suffix: a test's own queue names.
export function useQueues(connection: ConnectionOptions, suffix = ''): void {
  mode = { kind: 'queue', connection, queues: new Map(), suffix };
}

// Jobs run at once, in this process, each once per job id (tests): a failure is recorded, not thrown.
export function useInline(): InlineRun[] {
  const runs: InlineRun[] = [];
  mode = { kind: 'inline', runs, ids: new Set() };
  return runs;
}

export function inlineRuns(): InlineRun[] {
  return mode.kind === 'inline' ? mode.runs : [];
}

export function queue(name: string): Queue {
  if (mode.kind !== 'queue') throw new Error('no queue: jobs run inline');
  let q = mode.queues.get(name);
  if (!q) {
    q = queueOf(name + mode.suffix, mode.connection);
    mode.queues.set(name, q);
  }
  return q;
}

export function queues(): Queue[] {
  return mode.kind === 'queue' ? Object.values(QUEUES).map(queue) : [];
}

// A job as an inline run sees it: its id and data, a checkpoint kept in memory.
function inlineJob(def: JobDef, id: string, data: unknown): Job {
  const job = {
    id,
    name: def.name,
    data,
    attemptsMade: 0,
    opts: def.options,
    updateData: (next: unknown) => {
      job.data = next;
      return Promise.resolve();
    },
    updateProgress: () => Promise.resolve(),
    log: () => Promise.resolve(0),
  };
  return job as unknown as Job;
}

let inlineSeq = 0;

// Queue a job (its data checked against its schema); opts.jobId makes queueing it again a no-op. -> its id.
export async function enqueue<S extends z.ZodType>(
  def: JobDef<S>,
  data: z.input<S>,
  opts: JobsOptions = {},
): Promise<string> {
  if (opts.jobId?.includes(':')) throw new Error(`a job id may not hold ':' (${opts.jobId})`);
  if (mode.kind === 'queue') {
    const job = mode.suffix
      ? await queue(def.queue).add(def.name, def.schema.parse(data), { ...def.options, ...opts })
      : await add(queue(def.queue), def, data, opts);
    return job?.id ?? opts.jobId ?? ''; // null: an id the owner cancelled, never queued again
  }
  const id = opts.jobId ?? `${def.name}-${++inlineSeq}`;
  if (mode.ids.has(id)) return id;
  mode.ids.add(id);
  const checked = def.schema.parse(data);
  const handler = handlers.get(def.name);
  if (!handler) throw new Error(`no worker for job ${def.name}`);
  const run: InlineRun = { name: def.name, id, data: checked, error: '' };
  mode.runs.push(run);
  try {
    await handler.run(checked, inlineJob(def, id, checked), new AbortController().signal);
  } catch (error) {
    run.error = errorText(error);
    if (!(await away(error))) log.warn(`${def.name} ${id} failed:`, run.error);
  }
  return id;
}

// One worker per queue for the registered handlers. Concurrency per queue (reviews also get a queue-wide limit).
export function startWorkers(
  concurrency: Partial<Record<QueueName, number>> = {},
  opts: Partial<WorkerOptions> = {},
): Worker[] {
  if (mode.kind !== 'queue') throw new Error('no queue: jobs run inline');
  const { connection, suffix } = mode;
  const workers: Worker[] = [];
  for (const name of Object.values(QUEUES)) {
    const hs = registered().filter((h) => h.def.queue === name);
    if (!hs.length) continue;
    const renamed = hs.map((h) => ({ ...h, def: { ...h.def, queue: name + suffix } }));
    const worker = workerOf(name + suffix, renamed, connection, { concurrency: concurrency[name] ?? 4, ...opts });
    worker.on('failed', (job, error) => {
      // a job the agent's restart cut tries again (its attempts, or its next schedule): no warning for it
      void away(error).then((gone) => {
        if (!gone) log.warn(`${job?.name ?? 'job'} ${job?.id ?? ''} failed:`, error.message);
      });
    });
    for (const ended of ['completed', 'failed'] as const) worker.on(ended, touched);
    workers.push(worker);
  }
  return workers;
}

export async function closeQueues(): Promise<void> {
  if (mode.kind !== 'queue') return;
  for (const q of mode.queues.values()) await q.close();
  mode.queues.clear();
  mode = { kind: 'inline', runs: [], ids: new Set() }; // closed queues are not reopened by a later call
}
