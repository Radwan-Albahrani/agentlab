// The job that finishes a T3 link on a real queue: no data, it waits while a chat runs and restarts T3 once none does.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Queue, Worker } from 'bullmq';
import { Effect, Layer, type Context } from 'effect';
import { connection, obliterateAll, queueOf, workerOf } from '@agentlab/platform/queue';
import type { T3Client } from '@agentlab/t3';
import { AgentCtx } from '#backend/src/core/agent-ctx.ts';
import { AGENT, AgentQueue } from '#backend/src/core/queue.ts';
import { Runner } from '#backend/src/core/runner.ts';
import { SignInsT3Service } from '#backend/src/features/sign-ins/index.ts';
import { testCtx, until, type TestCtx } from '#tests/support/accounts/agent.ts';

const socket = process.env['AGENTLAB_TEST_QUEUE'];

describe.skipIf(!socket)('the T3 Connect link job', () => {
  let queue: Queue;
  let worker: Worker | undefined;
  let ctx: TestCtx;
  let busy = true;
  let restarts = 0;

  beforeEach(async () => {
    queue = queueOf(AGENT, connection(socket));
    await obliterateAll(queue);
    busy = true;
    restarts = 0;
    ctx = testCtx({ t3Connect: 'publish' });
    const client = ctx.t3.client();
    ctx.t3 = {
      ...ctx.t3,
      client: (): T3Client => ({
        ...client,
        busy: Effect.sync(() => busy),
        restartServer: Effect.sync(() => {
          restarts++;
        }),
      }),
    };
    ctx.sh.replies.set('t3 connect status', {
      code: 0,
      out: JSON.stringify({ desired: true, authenticated: true, linked: false }),
    });
  });

  afterEach(async () => {
    await worker?.close();
    worker = undefined;
    await obliterateAll(queue);
    await queue.close();
  });

  const service = async (): Promise<Context.Service.Shape<typeof SignInsT3Service>> =>
    Effect.runPromise(
      SignInsT3Service.pipe(
        Effect.provide(
          SignInsT3Service.layer.pipe(
            Layer.provide(AgentCtx.layer(ctx)),
            Layer.provide(AgentQueue.layer(queue)),
            Layer.provide(Runner.layer(Effect)),
          ),
        ),
      ),
    );

  test('one job with no data, delayed while busy, restarting T3 when idle', async () => {
    const t3 = await service();
    expect(await Effect.runPromise(t3.act({ action: 'connect', how: 'publish' }))).toBe('');
    ctx.sessions.screens.delete('t3'); // the sign-in ended
    await Effect.runPromise(t3.state);
    const jobs = await queue.getJobs();
    expect(jobs.map((j): [string | undefined, unknown] => [j.id, j.data])).toEqual([['t3-link', {}]]);
    worker = workerOf(AGENT, t3.handlers, connection(socket));
    expect(
      await until(
        () => queue.getDelayedCount(),
        (n) => n === 1,
      ),
    ).toBe(1);
    expect(restarts).toBe(0);
    busy = false;
    await (await queue.getDelayed())[0]?.promote();
    expect(
      await until(
        () => restarts,
        (n) => n === 1,
      ),
    ).toBe(1);
  });

  test('a restart that failed shows, until Connect is pressed again', async () => {
    const client = ctx.t3.client();
    ctx.t3 = {
      ...ctx.t3,
      client: (): T3Client => ({ ...client, restartServer: Effect.fail({ why: 'no such process' } as never) }),
    };
    busy = false;
    const t3 = await service();
    await Effect.runPromise(t3.act({ action: 'connect', how: 'publish' }));
    ctx.sessions.screens.delete('t3');
    await Effect.runPromise(t3.state);
    worker = workerOf(AGENT, t3.handlers, connection(socket));
    const failed = await until(
      () => Effect.runPromise(t3.state),
      (link) => link.state === 'failed',
    );
    expect([failed.state, failed.screen]).toEqual(['failed', 'no such process']);
    await Effect.runPromise(t3.act({ action: 'connect', how: 'publish' }));
    ctx.sessions.screens.delete('t3');
    expect((await Effect.runPromise(t3.state)).state).toBe('restarting');
  });

  test('a refused start queues nothing', async () => {
    const t3 = await service();
    expect(await Effect.runPromise(t3.act({ action: 'connect', how: 'remote' }))).toContain('notifications only');
    expect(await queue.getJobs()).toEqual([]);
  });
});
