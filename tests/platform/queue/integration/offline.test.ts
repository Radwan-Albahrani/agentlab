// A job that fails only because the internet is down waits for it, on a real Valkey (AGENTLAB_TEST_QUEUE).
import { afterAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { UnrecoverableError, type Job, type Queue, type Worker } from 'bullmq';
import { z } from 'zod';
import { networkError } from '#packages/platform/src/io/online.ts';
import {
  add,
  auditOf,
  connection,
  defineJob,
  EndedError,
  handle,
  queueOf,
  RELEASE_AFTER_MS,
  schedulesOf,
  viewOf,
  workerOf,
  type JobDef,
} from '#packages/platform/src/queue/index.ts';

const socket = process.env['AGENTLAB_TEST_QUEUE'];
const open: (Queue | Worker)[] = [];

afterAll(async () => {
  for (const q of open.toReversed()) await q.close();
});

async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (ok(value) || Date.now() > end) return value;
    await Bun.sleep(50);
  }
}

interface Machine {
  up: boolean;
  runs: number;
}

// A queue whose one kind of job calls out: it fails as a call would while `machine` has no internet, else with `broken`.
function calling(
  broken?: string,
  Thrown: new (message: string) => Error = Error,
): { queue: Queue; def: JobDef<z.ZodObject>; machine: Machine } {
  const name = `test-${randomBytes(4).toString('hex')}`;
  const queue = queueOf(name, connection(socket));
  const def = defineJob({
    queue: name,
    name: 'call',
    schema: z.object({}),
    title: () => 'Call out',
    options: { attempts: 2, backoff: { type: 'fixed', delay: 50 } },
  });
  const machine: Machine = { up: false, runs: 0 };
  const worker = workerOf(
    name,
    [
      handle(def, async () => {
        machine.runs += 1;
        await Promise.resolve();
        if (broken) throw new Thrown(broken);
        if (!machine.up) {
          throw new Error('GitHub did not show it', { cause: new Error('getaddrinfo EAI_AGAIN example.com') });
        }
      }),
    ],
    connection(socket),
    {},
    RELEASE_AFTER_MS,
    { offline: (error) => Promise.resolve(!machine.up && (broken === undefined || networkError(error))), lookMs: 100 },
  );
  open.push(queue, worker);
  return { queue, def, machine };
}

function must(job: Job | null): Job {
  if (!job) throw new Error('not added');
  return job;
}

describe.skipIf(!socket)('a job while the internet is down', () => {
  test('waits without spending a try, says so once, and completes after the return', async () => {
    const { queue, def, machine } = calling();
    const job = must(await add(queue, def, {}));
    await until(
      () => Promise.resolve(machine.runs),
      (n) => n >= 4,
    );
    const waiting = must((await queue.getJob(job.id ?? '')) ?? null);
    expect(waiting.attemptsMade).toBe(0);
    await until(
      () => job.getState(),
      (s) => s === 'delayed',
    );
    expect(await viewOf(queue, must((await queue.getJob(job.id ?? '')) ?? null), 'x')).toMatchObject({
      state: 'delayed',
      why: 'no internet',
    });
    expect((await auditOf(queue, job.id ?? '')).map((a) => [a.what, a.why])).toEqual([['Waiting', 'no internet']]);
    expect(await queue.getFailedCount()).toBe(0);
    machine.up = true;
    expect(
      await until(
        () => job.getState(),
        (s) => s === 'completed',
      ),
    ).toBe('completed');
  });

  test('a failure that is not the network still fails', async () => {
    const { queue, def } = calling('channel_not_found');
    const job = must(await add(queue, def, {}));
    expect(
      await until(
        () => job.getState(),
        (s) => s === 'failed',
      ),
    ).toBe('failed');
  });

  test('work that ran to its end is never run again, whatever its words read like', async () => {
    const { queue, def, machine } = calling('the download timed out', EndedError);
    const job = must(await add(queue, def, {}));
    expect(
      await until(
        () => job.getState(),
        (s) => s === 'failed',
      ),
    ).toBe('failed');
    expect(machine.runs).toBe(1);
  });

  test('a final failure waits only when nothing had gone out', async () => {
    const cut = calling('the health check timed out', UnrecoverableError);
    const unsent = calling('getaddrinfo ENOTFOUND example.com', UnrecoverableError);
    const cutJob = must(await add(cut.queue, cut.def, {}));
    await add(unsent.queue, unsent.def, {});
    await until(
      () => cutJob.getState(),
      (s) => s === 'failed',
    );
    await until(
      () => Promise.resolve(unsent.machine.runs),
      (n) => n >= 2,
    );
    expect(cut.machine.runs).toBe(1);
    expect(unsent.machine.runs).toBeGreaterThanOrEqual(2);
    expect(await unsent.queue.getFailedCount()).toBe(0);
  });

  test('a periodic run that comes again soon leaves nothing behind', async () => {
    const { queue, def, machine } = calling();
    await queue.upsertJobScheduler('pass', { every: 500 }, { name: def.name, data: {}, opts: def.options });
    await until(
      () => Promise.resolve(machine.runs),
      (n) => n >= 3,
    );
    await queue.removeJobScheduler('pass');
    expect(await queue.getFailedCount()).toBe(0);
    expect((await schedulesOf(queue)).find((s) => s.name === 'pass')?.last ?? null).toBeNull();
    expect((await queue.getDelayedCount()) + (await queue.getWaitingCount())).toBe(0);
  });

  test('a periodic run whose next is far off waits for the return', async () => {
    const { queue, def, machine } = calling();
    await queue.upsertJobScheduler('daily', { every: 86_400_000 }, { name: def.name, data: {}, opts: def.options });
    await until(
      () => Promise.resolve(machine.runs),
      (n) => n >= 3,
    );
    expect(await queue.getFailedCount()).toBe(0);
    machine.up = true;
    const last = await until(
      async () => (await schedulesOf(queue)).find((s) => s.name === 'daily')?.last ?? null,
      (run) => run !== null,
    );
    expect(last?.ok).toBe(true);
    await queue.removeJobScheduler('daily');
  });
});
