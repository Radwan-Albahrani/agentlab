// The hub's background work, on its own queue (Valkey, no network, only the hub mounts its socket):
//   push: one notification to one device (web push) or one person's iPhone (Bark), retried while the service is down
//         (the push feature's jobs);
//   asks: what the hub asks a companion (an answer to a decision, a task to start, a refresh), retried while the
//         companion can't take it. An approval waits HOLD_MS as a delayed job first, so the owner can undo it.
import type { JobView } from '@agentlab/core/jobs';
import {
  add,
  cancelledJob,
  defineJob,
  handle,
  idle,
  jobsApi,
  queueOf,
  retryFailed,
  viewOf,
  workerOf,
  type JobDef,
  type JobsApi,
} from '@agentlab/platform/queue';
import type { ConnectionOptions, Queue, Worker } from 'bullmq';
import { sha256Hex } from '@agentlab/platform/utils/hash';
import { z } from 'zod';
import { HubAsk, type AskBox } from '@/features/companions/index.ts';
import { ASKS } from '@/core/queue.ts';
import type { RunApi } from '@/core/runner.ts';
import {
  barkJob,
  PUSH,
  PUSH_DEFS,
  PushJobs,
  webPushJob,
  type Ping,
  type PushBackground,
  type PushSenders,
  type WebPushData,
} from '@/features/push/index.ts';

// a stop that waits an hour is no stop: a companion restarts in a minute or two, so it is tried every 5 s for 4 min
const STOP_TRIES = { attempts: 48, backoff: { type: 'fixed', delay: 5000 } };
const STOP_WAIT_MS = 4000; // how long the owner's tap waits to hear the companion took the stop
export const HOLD_MS = 6000; // an approval waits this long in the hub before it reaches the companion

export const askJob = defineJob({
  queue: ASKS,
  name: 'ask',
  schema: z.object({ companion: z.string(), ask: HubAsk }),
  title: (d) => `${ASK_WORDS[d.ask.type]} to ${d.companion}`,
});

const ASK_WORDS: Record<HubAsk['type'], string> = {
  task: 'A task from the hub',
  decide: 'Your answer',
  change: 'Your change',
  poll: 'A poll change',
  pulls: 'A pull request refresh',
  channels: 'A channel refresh',
  review: 'A review request',
  remirror: 'A new copy of a case',
  stop: 'A stop of a task',
  test: 'A test message',
};

const HUB_DEFS: readonly JobDef[] = [...PUSH_DEFS, askJob];

// What the hub hands to its queue; a fake in tests that run without Valkey.
export interface Background extends PushBackground {
  ask(companion: string, ask: HubAsk): Promise<void>;
  // a stop of a task, tried again every few seconds while the companion can't take it; false when it had not taken it
  // after a few seconds (it is restarting)
  stop(companion: string, task: string): Promise<boolean>;
  // an approval held HOLD_MS before it goes (returned, in ms); a newer answer to the same decision replaces it
  hold(companion: string, decision: string): Promise<number>;
  // takes back a held approval; false when there was none (or it has gone to the companion)
  unhold(companion: string, decision: string): Promise<boolean>;
  // the asks to this companion that ran out of tries, as UIs see them
  failedAsks(companion: string): Promise<JobView[]>;
  // one of those tried again, or dismissed; false when it is no such job
  againAsk(companion: string, id: string, act: 'retry' | 'dismiss'): Promise<boolean>;
  // the hub's own queues for the Jobs page: their API, and whose each job is (a person's push, a companion's ask)
  readonly jobsApi: JobsApi | null;
  whose(queue: string, id: string, data?: unknown): Promise<Whose>;
}

// Whom a job of the hub's own is for: the person a push goes to, the companion an ask goes to.
export interface Whose {
  person?: string;
  companion?: string;
}

export function whoseData(queue: string, data: unknown): Whose {
  if (queue === PUSH) {
    const p = (data as { person?: unknown } | null)?.person;
    return typeof p === 'string' ? { person: p } : {};
  }
  const c = (data as { companion?: unknown } | null)?.companion;
  return typeof c === 'string' ? { companion: c } : {};
}

export function holdId(companion: string, decision: string): string {
  return `hold-${companion}-${sha256Hex(decision, 24)}`;
}

export class Queues implements Background {
  readonly push: Queue;
  readonly asks: Queue;

  readonly jobsApi: JobsApi;

  constructor(connection: ConnectionOptions) {
    this.push = queueOf(PUSH, connection);
    this.asks = queueOf(ASKS, connection);
    this.jobsApi = jobsApi(this.all, HUB_DEFS);
  }

  async whose(queue: string, id: string, data?: unknown): Promise<Whose> {
    if (data !== undefined) return whoseData(queue, data);
    const q = this.all.find((x) => x.name === queue);
    const job = await q?.getJob(id);
    if (job) return whoseData(queue, job.data);
    const c = q ? await cancelledJob(q, id) : undefined; // cancelled and gone: its record keeps its data
    return whoseData(queue, c?.data);
  }

  get all(): Queue[] {
    return [this.push, this.asks];
  }

  async webPush(data: WebPushData): Promise<void> {
    await add(this.push, webPushJob, data);
  }

  async bark(p: Ping): Promise<void> {
    await add(this.push, barkJob, p);
  }

  async ask(companion: string, ask: HubAsk): Promise<void> {
    await add(this.asks, askJob, { companion, ask });
  }

  async stop(companion: string, task: string): Promise<boolean> {
    const ask: HubAsk = { type: 'stop', task };
    const job = await add(this.asks, askJob, { companion, ask }, STOP_TRIES);
    const end = Date.now() + STOP_WAIT_MS;
    do {
      if (job && (await job.getState()) === 'completed') return true;
      await idle(200);
    } while (Date.now() < end);
    return false;
  }

  async hold(companion: string, decision: string): Promise<number> {
    await this.unhold(companion, decision);
    const ask: HubAsk = { type: 'decide', decision, approve: true };
    await add(this.asks, askJob, { companion, ask }, { jobId: holdId(companion, decision), delay: HOLD_MS });
    return HOLD_MS;
  }

  async unhold(companion: string, decision: string): Promise<boolean> {
    const job = await this.asks.getJob(holdId(companion, decision));
    if (!job || !(await job.isDelayed())) return false;
    try {
      await job.remove();
      return true;
    } catch {
      return false; // it started in the meantime: it has gone to the companion
    }
  }

  async failedAsks(companion: string): Promise<JobView[]> {
    const out: JobView[] = [];
    for (const job of await this.asks.getJobs(['failed'], 0, 199)) {
      const parsed = askJob.schema.safeParse(job.data);
      if (parsed.success && parsed.data.companion === companion)
        out.push(await viewOf(this.asks, job, askJob.title(parsed.data)));
    }
    return out;
  }

  async againAsk(companion: string, id: string, act: 'retry' | 'dismiss'): Promise<boolean> {
    const job = await this.asks.getJob(id);
    const parsed = askJob.schema.safeParse(job?.data);
    if (!job || !parsed.success || parsed.data.companion !== companion || !(await job.isFailed())) return false;
    if (act === 'retry') await retryFailed(this.asks, job);
    else await job.remove();
    return true;
  }

  async close(): Promise<void> {
    await Promise.all(this.all.map((q) => q.close()));
  }
}

export interface Senders extends PushSenders {
  askBox: AskBox;
}

export function workers(connection: ConnectionOptions, s: Senders, run: Pick<RunApi, 'sync'>): Worker[] {
  return [
    run.sync(PushJobs.make(s).worker(connection)),
    workerOf(
      ASKS,
      [
        handle(askJob, async (d, job) => {
          await s.askBox.give(d.companion, job.id ?? '', d.ask);
          return 'given';
        }),
      ],
      connection,
      { concurrency: 4 },
    ),
  ];
}
