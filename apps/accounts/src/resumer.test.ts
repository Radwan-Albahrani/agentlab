// The resumer on a real Valkey (scripts/check.sh ts sets AGENTLAB_TEST_QUEUE): one delayed resume job per stopped run.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { Queue, Worker } from 'bullmq';
import { connection, handle, queueOf, workerOf } from '@agentlab/queue';
import { AGENT, resume } from './queue.ts';
import * as resumer from './resumer.ts';
import { dig, testCtx, until } from './testing.ts';

const socket = process.env['AGENTLAB_TEST_QUEUE'];
const NOW = 1_800_000_000;
const open: (Queue | Worker)[] = [];

afterAll(async () => {
  for (const q of open.reverse()) await q.close();
});

function stopped(run: string, resetsAt: number | null, at = NOW - 7200, thread?: string): resumer.Stopped {
  return { thread: thread ?? `t-${run}`, title: `Chat ${run}`, run, stopped: at, resets_at: resetsAt };
}

describe('the nudge', () => {
  test('is due a minute after the reset, or an hour and a minute after the stop when nothing says when', () => {
    expect(resumer.dueOf(stopped('r1', NOW - 61))).toBe(NOW - 1);
    expect(resumer.dueOf(stopped('r4', null, NOW - 3700))).toBe(NOW - 40);
  });

  test('says the limit stopped the helpers too and how to pick them up', async () => {
    const ctx = testCtx();
    expect(await resumer.sayContinue(ctx, 'T1')).toEqual({ ok: true, detail: '' });
    const [sent] = ctx.sh.execs;
    expect(sent?.argv).toEqual(['t3', 'thread', 'send', '--json', 'T1', '-']);
    expect(sent?.opts.cwd).toBe(ctx.env.workspace);
    const text = sent?.opts.input ?? '';
    expect(text.startsWith('Continue: the usage limit')).toBe(true);
    for (const words of ['Nothing failed', 'check each helper', 'Do not take a helper']) expect(text).toContain(words);
  });

  test('runs on the host agent in its own workspace', async () => {
    const ctx = testCtx({ workspace: '/root/work' });
    await resumer.sayContinue(ctx, 'T1');
    expect(ctx.sh.execs[0]?.opts.cwd).toBe('/root/work');
  });

  test('is dropped when the chat was started again some other way, and sent while it is still stopped', async () => {
    const ctx = testCtx();
    const data = {
      run: 'r1',
      thread: 't-r1',
      title: '',
      stopped: NOW,
      resetsAt: null,
      due: NOW,
      by: 'schedule' as const,
    };
    const sent: string[] = [];
    const send = (thread: string) => {
      sent.push(thread);
      return Promise.resolve({ ok: true, detail: '' });
    };
    expect(await resumer.runResume(ctx, data, () => Promise.resolve([]), send)).toEqual({
      outcome: 'dropped',
      note: resumer.DROPPED,
    });
    expect(await resumer.runResume(ctx, data, () => Promise.resolve([stopped('r1', null)]), send)).toEqual({
      outcome: 'sent',
    });
    // T3 could not say which chats are stopped: a scheduled one waits, the hub's "Nudge now" is sent
    const later = () => Promise.reject(new Error('later'));
    expect(resumer.runResume(ctx, data, () => Promise.resolve(undefined), send, later)).rejects.toThrow('later');
    const hub = { ...data, by: 'hub' as const };
    expect(await resumer.runResume(ctx, hub, () => Promise.resolve(undefined), send, later)).toEqual({
      outcome: 'sent',
    });
    expect(sent).toEqual(['t-r1', 't-r1']);
    const refuse = () => Promise.resolve({ ok: false, detail: 'server down' });
    expect(resumer.runResume(ctx, hub, () => Promise.resolve(undefined), refuse)).rejects.toThrow('server down');
  });
});

describe.skipIf(!socket)('resume jobs', () => {
  let queue: Queue;
  beforeEach(async () => {
    queue = queueOf(AGENT, connection(socket));
    open.push(queue);
    await queue.obliterate({ force: true });
  });

  async function delays(): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const job of await queue.getJobs(['delayed', 'waiting']))
      out[String(dig(job.data, 'run'))] = job.opts.delay ?? 0;
    return out;
  }

  test('each stopped chat gets one job, due a minute after its reset; a new stop of the same chat gets its own', async () => {
    const ctx = testCtx();
    ctx.now = () => NOW;
    const chats = [
      stopped('r1', NOW - 61),
      stopped('r2', NOW - 30),
      stopped('r3', NOW + 500),
      stopped('r4', null, NOW - 3700),
      stopped('r5', null, NOW - 600),
    ];
    await resumer.scan(ctx, queue, chats);
    await resumer.scan(ctx, queue, chats); // never twice for a stopped run
    expect(await delays()).toEqual({ r1: 0, r2: 30_000, r3: 560_000, r4: 0, r5: 3_060_000 });
    await resumer.scan(ctx, queue, [...chats, stopped('r6', NOW + 400, NOW, 't-r1')]);
    expect(Object.keys(await delays()).sort()).toEqual(['r1', 'r2', 'r3', 'r4', 'r5', 'r6']);
    const r3 = (await resumer.listing(queue)).find((n) => n.run === 'r3');
    expect([r3?.title, r3?.due, r3?.by, r3?.tries, r3?.state]).toEqual([
      'Chat r3',
      NOW + 560,
      'schedule',
      0,
      'scheduled',
    ]);
    expect(await resumer.pausedUntil(queue, NOW)).toBe(NOW + 30);
  });

  test('T3 not answering changes nothing; a chat no longer stopped has its job run now, to be dropped', async () => {
    const ctx = testCtx();
    ctx.now = () => NOW;
    await resumer.scan(ctx, queue, [stopped('r1', NOW + 600)]);
    await resumer.scan(ctx, queue, undefined);
    expect(await delays()).toEqual({ r1: 660_000 });
    await resumer.scan(ctx, queue, []);
    expect((await queue.getJob(resumer.jobId('r1')))?.isWaiting()).resolves.toBe(true);
  });

  test('a refused "continue" is tried again, then given up with why', async () => {
    const ctx = testCtx();
    ctx.now = () => NOW;
    await resumer.scan(ctx, queue, [stopped('r1', NOW - 100)]);
    const job = await queue.getJob(resumer.jobId('r1'));
    await job?.remove();
    const data = { ...(job?.data as object) };
    await queue.add(resume.name, data, {
      jobId: resumer.jobId('r1'),
      attempts: 5,
      backoff: { type: 'fixed', delay: 10 },
    });
    const worker = workerOf(
      AGENT,
      [
        handle(resume, (d) =>
          resumer.runResume(
            ctx,
            d,
            () => Promise.resolve([stopped('r1', NOW - 100)]),
            () => Promise.resolve({ ok: false, detail: 'server down' }),
          ),
        ),
      ],
      connection(socket),
    );
    open.push(worker);
    const [n] = await until(
      () => resumer.listing(queue),
      (ns) => ns[0]?.state === 'gave_up',
    );
    await worker.close();
    expect([n?.state, n?.tries, n?.note]).toEqual(['gave_up', 5, 'server down']);
    // what is over is shown three days, then forgotten
    expect(await resumer.listing(queue, Date.now() / 1000 + resumer.KEEP_S + 1)).toEqual([]);
  });

  test('while T3 cannot say which chats are stopped, a due job waits for the next scan without using a try', async () => {
    const ctx = testCtx();
    ctx.now = () => NOW;
    await resumer.scan(ctx, queue, [stopped('r1', NOW - 100)]);
    const sent: string[] = [];
    let asked = 0;
    const worker = workerOf(
      AGENT,
      [
        handle(resume, (d, job) =>
          resumer.runResume(
            ctx,
            d,
            () => {
              asked += 1;
              return Promise.resolve(undefined);
            },
            (thread) => {
              sent.push(thread);
              return Promise.resolve({ ok: true, detail: '' });
            },
            () => resumer.postpone(job),
          ),
        ),
      ],
      connection(socket),
    );
    open.push(worker);
    await until(
      () => asked,
      (n) => n > 0,
    );
    const job = await until(
      () => queue.getJob(resumer.jobId('r1')),
      (j) => j?.delay !== undefined && j.delay > 0,
    );
    await worker.close();
    expect(await job?.getState()).toBe('delayed');
    expect([job?.attemptsMade, sent]).toEqual([0, []]);
    expect((await resumer.listing(queue))[0]?.state).toBe('scheduled');
  });

  test("the hub's Nudge now sends a scheduled or failed one at once, and only those", async () => {
    const ctx = testCtx();
    ctx.now = () => NOW;
    await resumer.scan(ctx, queue, [stopped('r1', NOW + 3600)]);
    const sent: string[] = [];
    const worker = workerOf(
      AGENT,
      [
        handle(resume, (d) =>
          resumer.runResume(
            ctx,
            d,
            () => Promise.resolve(undefined),
            (thread) => {
              sent.push(thread);
              return Promise.resolve({ ok: true, detail: '' });
            },
          ),
        ),
      ],
      connection(socket),
    );
    open.push(worker);
    expect(await resumer.nudgeNow(ctx, queue, 'r1')).toBe('');
    const [n] = await resumer.listing(queue);
    expect([sent, n?.state, n?.by]).toEqual([['t-r1'], 'sent', 'hub']);
    expect(await resumer.nudgeNow(ctx, queue, 'r1')).toBe('nothing is waiting to be nudged there');
    expect(await resumer.nudgeNow(ctx, queue, 'nope')).toBe('nothing is waiting to be nudged there');
    await worker.close();
  });

  test("the hub's Nudge all sends every open one at once and says which T3 refused", async () => {
    const ctx = testCtx();
    ctx.now = () => NOW;
    await resumer.scan(ctx, queue, [stopped('r1', NOW + 3600), stopped('r2', NOW + 3600), stopped('r3', NOW + 3600)]);
    const sent: string[] = [];
    const worker = workerOf(
      AGENT,
      [
        handle(resume, (d) =>
          resumer.runResume(
            ctx,
            d,
            () => Promise.resolve(undefined),
            (thread) => {
              sent.push(thread);
              return Promise.resolve(thread === 't-r2' ? { ok: false, detail: 'busy' } : { ok: true, detail: '' });
            },
          ),
        ),
      ],
      connection(socket),
    );
    open.push(worker);
    expect(await resumer.nudgeAll(ctx, queue)).toEqual({
      continued: 2,
      refused: [{ run: 'r2', title: 'Chat r2', why: 'busy' }],
    });
    expect(sent.toSorted()).toEqual(['t-r1', 't-r2', 't-r3']);
    await worker.close();
  });
});
