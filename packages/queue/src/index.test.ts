// The queue on a real Valkey (scripts/check.sh ts starts one and sets AGENTLAB_TEST_QUEUE); without one only the pure
// parts run.
import { afterAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { jobs } from '@agentlab/contracts/jobs';
import { useContracts } from '@agentlab/contracts/fastify';
import { client } from '@agentlab/contracts';
import type { Queue, Worker } from 'bullmq';
import Fastify from 'fastify';
import { z } from 'zod';
import { serveJobs } from './fastify.ts';
import {
  add,
  connection,
  defineJob,
  handle,
  queueOf,
  serverArgs,
  stateOf,
  titleOf,
  viewOf,
  workerOf,
} from './index.ts';

const socket = process.env['AGENTLAB_TEST_QUEUE'];
const open: (Queue | Worker)[] = [];

afterAll(async () => {
  for (const q of open.reverse()) await q.close();
});

async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (ok(value) || Date.now() > end) return value;
    await Bun.sleep(50);
  }
}

function fresh(): { name: string; queue: Queue } {
  const name = `test-${randomBytes(4).toString('hex')}`;
  const queue = queueOf(name, connection(socket));
  open.push(queue);
  return { name, queue };
}

describe('pure parts', () => {
  test("BullMQ's states as UIs name them", () => {
    expect(stateOf('delayed', 0)).toBe('delayed');
    expect(stateOf('delayed', 2)).toBe('retrying');
    expect(stateOf('prioritized', 0)).toBe('waiting');
    expect(stateOf('waiting-children', 0)).toBe('waiting');
    expect(stateOf('failed', 8)).toBe('failed');
  });

  test('no socket, no connection', () => {
    expect(() => connection('')).toThrow('AGENTLAB_QUEUE');
  });

  test('every stack runs its queue on a socket, append-only, never evicting', () => {
    const args = serverArgs('/q/valkey.sock', '/q/data').join(' ');
    expect(args).toContain('--port 0');
    expect(args).toContain('--appendonly yes');
    expect(args).toContain('--maxmemory-policy noeviction');
  });
});

describe.skipIf(!socket)('on a real queue', () => {
  test('a failing try is retried with backoff, then the job completes', async () => {
    const { name, queue } = fresh();
    const review = defineJob({
      queue: name,
      name: 'review',
      schema: z.object({ pr: z.string() }),
      title: (d) => `Review ${d.pr}`,
      options: { attempts: 3, backoff: { type: 'fixed', delay: 1500 } },
    });
    let tries = 0;
    open.push(
      workerOf(
        name,
        [
          handle(review, async (data) => {
            tries += 1;
            await Promise.resolve();
            if (tries === 1) throw new Error('T3 did not answer');
            return `reviewed ${data.pr}`;
          }),
        ],
        connection(socket),
      ),
    );
    const job = await add(queue, review, { pr: 'acme/app#7' }, { jobId: 'review-acme/app#7' });
    const retrying = await until(
      async () => viewOf(queue, (await queue.getJob(job.id ?? '')) ?? job, 'x'),
      (v) => v.state === 'retrying',
    );
    expect(retrying).toMatchObject({ state: 'retrying', attempt: 1, attempts: 3, failedReason: 'T3 did not answer' });
    expect(retrying.nextTryAt).toBeGreaterThan(Date.now() - 100);
    const done = await until(
      () => job.getState(),
      (s) => s === 'completed',
    );
    expect(done).toBe('completed');
    expect(titleOf([review], job)).toBe('Review acme/app#7');
  });

  test('out of tries: failed with its reason, kept, and a retry runs it again', async () => {
    const { name, queue } = fresh();
    const send = defineJob({
      queue: name,
      name: 'send',
      schema: z.object({ to: z.string() }),
      title: (d) => `Send to ${d.to}`,
      options: { attempts: 2, backoff: { type: 'fixed', delay: 50 } },
    });
    let fixed = false;
    open.push(
      workerOf(
        name,
        [
          handle(send, async () => {
            await Promise.resolve();
            if (!fixed) throw new Error('Slack refused: ratelimited');
          }),
        ],
        connection(socket),
      ),
    );
    const job = await add(queue, send, { to: 'owner' });
    await until(
      () => job.getState(),
      (s) => s === 'failed',
    );
    const failed = await viewOf(queue, (await queue.getJob(job.id ?? '')) ?? job, 'Send');
    expect(failed).toMatchObject({ state: 'failed', attempt: 2, failedReason: 'Slack refused: ratelimited' });
    fixed = true;
    await (await queue.getJob(job.id ?? ''))?.retry('failed');
    expect(
      await until(
        () => job.getState(),
        (s) => s === 'completed',
      ),
    ).toBe('completed');
  });

  test('data that does not fit fails at once, without retries', async () => {
    const { name, queue } = fresh();
    const turn = defineJob({ queue: name, name: 'turn', schema: z.object({ task: z.string() }), title: () => 'Turn' });
    open.push(workerOf(name, [handle(turn, async () => Promise.resolve())], connection(socket)));
    const job = await queue.add('turn', { task: 7 });
    await until(
      () => job.getState(),
      (s) => s === 'failed',
    );
    const failed = await queue.getJob(job.id ?? '');
    expect(failed?.attemptsMade).toBe(1);
    expect(failed?.failedReason).toContain('bad data');
  });

  test('the jobs API: a failed job is listed with its title and reason, and retried from a UI', async () => {
    const { name, queue } = fresh();
    const post = defineJob({
      queue: name,
      name: 'post',
      schema: z.object({ channel: z.string() }),
      title: (d) => `Post in ${d.channel}`,
      options: { attempts: 1 },
    });
    let up = false;
    open.push(
      workerOf(
        name,
        [
          handle(post, async () => {
            await Promise.resolve();
            if (!up) throw new Error('channel not found');
          }),
        ],
        connection(socket),
      ),
    );
    const app = Fastify();
    useContracts(app);
    serveJobs(app, [queue], [post]);
    const base = await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const job = await add(queue, post, { channel: '#releases' });
      await until(
        () => job.getState(),
        (s) => s === 'failed',
      );
      const api = client(jobs, { base });
      const { jobs: listed } = await api.list({ state: 'failed' });
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({ id: job.id, title: 'Post in #releases', failedReason: 'channel not found' });
      expect(await api.retry({ queue: name, id: 'nope' }).catch((e: unknown) => e)).toMatchObject({ status: 404 });
      up = true;
      await api.retry({ queue: name, id: job.id ?? '' });
      expect(
        await until(
          () => job.getState(),
          (s) => s === 'completed',
        ),
      ).toBe('completed');
      const again = await api.retry({ queue: name, id: job.id ?? '' }).catch((e: unknown) => e);
      expect(again).toMatchObject({ status: 409 });
    } finally {
      await app.close();
    }
  });

  test('a job whose worker died is picked up by another (stalled-job recovery)', async () => {
    const { name, queue } = fresh();
    const long = defineJob({ queue: name, name: 'long', schema: z.object({}), title: () => 'Long' });
    const fast = { lockDuration: 1000, stalledInterval: 500 };
    const dying = workerOf(name, [handle(long, () => new Promise<never>(() => undefined))], connection(socket), fast);
    const job = await add(queue, long, {});
    await until(
      () => job.getState(),
      (s) => s === 'active',
    );
    await dying.close(true); // the process "died": its lock is never renewed
    let resumed = false;
    open.push(
      workerOf(
        name,
        [
          handle(long, async () => {
            resumed = true;
            await Promise.resolve();
          }),
        ],
        connection(socket),
        fast,
      ),
    );
    expect(
      await until(
        () => job.getState(),
        (s) => s === 'completed',
        20_000,
      ),
    ).toBe('completed');
    expect(resumed).toBe(true);
  }, 30_000);
});
