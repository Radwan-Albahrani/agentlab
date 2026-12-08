// The resumer on a real Valkey (scripts/check.sh ts sets AGENTLAB_TEST_QUEUE): one delayed resume job per stopped run.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Queue, Worker } from 'bullmq';
import { CANCELLED_KEEP_MS, connection, handle, obliterateAll, queueOf, workerOf } from '@agentlab/platform/queue';
import { AGENT, resume } from '#accounts/src/queue.ts';
import * as resumer from '#accounts/src/resumer.ts';
import { dig, testCtx, until } from '#accounts/src/testing.ts';

const socket = process.env['AGENTLAB_TEST_QUEUE'];
const NOW = 1_800_000_000;
const open: (Queue | Worker)[] = [];

afterAll(async () => {
  for (const q of open.toReversed()) await q.close();
});

function stopped(run: string, resetsAt: number | null, at = NOW - 7200, thread?: string): resumer.Stopped {
  return { thread: thread ?? `t-${run}`, title: `Chat ${run}`, run, stopped: at, resets_at: resetsAt };
}

// no chat is settled; or these runs' chats are, for these reasons
const none: resumer.SettledOf = () => Promise.resolve({});
const settledAs =
  (why: Record<string, string>): resumer.SettledOf =>
  (runs) =>
    Promise.resolve(Object.fromEntries(runs.flatMap((r) => (why[r] ? [[r, why[r]]] : []))));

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

  test('asks agent-t3 which of the runs are settled, and nothing for no runs', async () => {
    const ctx = testCtx();
    ctx.sh.answer = (argv) =>
      argv[0] === 'agent-t3' ? { code: 0, stdout: '{"r1":"archived"}', stderr: '' } : undefined;
    expect(await resumer.settledNow(ctx, ['r1', 'r2'])).toEqual({ r1: 'archived' });
    expect(ctx.sh.execs[0]?.argv).toEqual(['agent-t3', 'settled', 'r1', 'r2']);
    expect(await resumer.settledNow(ctx, [])).toEqual({});
    expect(ctx.sh.execs.length).toBe(1);
    ctx.sh.answer = () => ({ code: 1, stdout: '', stderr: 'no database' });
    expect(await resumer.settledNow(ctx, ['r1'])).toBeUndefined();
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
    const io = { settled: none, send };
    expect(await resumer.runResume(ctx, data, { ...io, stoppedNow: () => Promise.resolve([]) })).toEqual({
      outcome: 'dropped',
      note: resumer.DROPPED,
    });
    expect(
      await resumer.runResume(ctx, data, { ...io, stoppedNow: () => Promise.resolve([stopped('r1', null)]) }),
    ).toEqual({ outcome: 'sent' });
    // T3 could not say which chats are stopped: a scheduled one waits, the hub's "Nudge now" is sent
    const later = () => Promise.reject(new Error('later'));
    const unknown = { ...io, stoppedNow: () => Promise.resolve(undefined), later };
    expect(resumer.runResume(ctx, data, unknown)).rejects.toThrow('later');
    const hub = { ...data, by: 'hub' as const };
    expect(await resumer.runResume(ctx, hub, unknown)).toEqual({ outcome: 'sent' });
    expect(sent).toEqual(['t-r1', 't-r1']);
    const refuse = () => Promise.resolve({ ok: false, detail: 'server down' });
    expect(resumer.runResume(ctx, hub, { ...unknown, send: refuse })).rejects.toThrow('server down');
  });

  test('is dropped, saying why, when its chat is settled, even from the hub; waits while T3 cannot say', async () => {
    const ctx = testCtx();
    const data = { run: 'r1', thread: 't-r1', title: '', stopped: NOW, resetsAt: null, due: NOW, by: 'hub' as const };
    const sent: string[] = [];
    const io = {
      stoppedNow: () => Promise.resolve([stopped('r1', null)]),
      send: (thread: string) => {
        sent.push(thread);
        return Promise.resolve({ ok: true, detail: '' });
      },
      later: () => Promise.reject(new Error('later')),
    };
    for (const why of ['archived', 'marked settled in T3', 'you wrote in it since', 'a later run finished']) {
      expect(await resumer.runResume(ctx, data, { ...io, settled: settledAs({ r1: why }) })).toEqual({
        outcome: 'dropped',
        note: `settled: ${why}`,
      });
    }
    const unsure = { ...io, settled: () => Promise.resolve(undefined) };
    expect(resumer.runResume(ctx, { ...data, by: 'schedule' }, unsure)).rejects.toThrow('later');
    expect(sent).toEqual([]);
  });
});

describe.skipIf(!socket)('resume jobs', () => {
  let queue: Queue;

  async function empty(): Promise<void> {
    await obliterateAll(queue);
    // the resumer's own record of cancelled chats sits beside the queue's keys too
    await (await resumer.valkey(queue)).del(resumer.CANCELLED);
  }

  beforeEach(async () => {
    queue = queueOf(AGENT, connection(socket));
    open.push(queue);
    await empty();
  });

  // a run left cancelled here would keep its job from being added in the next file on the agent queue (migrate's)
  afterEach(empty);

  async function delays(): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const job of await queue.getJobs(['delayed', 'waiting']))
      out[String(dig(job.data, 'run'))] = job.opts.delay ?? 0;
    return out;
  }

  function sender(sent: string[], answer = (_thread: string) => ({ ok: true, detail: '' })) {
    return (thread: string) => {
      sent.push(thread);
      return Promise.resolve(answer(thread));
    };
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
    await resumer.scan(ctx, queue, chats, none);
    await resumer.scan(ctx, queue, chats, none); // never twice for a stopped run
    expect(await delays()).toEqual({ r1: 0, r2: 30_000, r3: 560_000, r4: 0, r5: 3_060_000 });
    await resumer.scan(ctx, queue, [...chats, stopped('r6', NOW + 400, NOW, 't-r1')], none);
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
    await resumer.scan(ctx, queue, [stopped('r1', NOW + 600)], none);
    await resumer.scan(ctx, queue, undefined, none);
    expect(await delays()).toEqual({ r1: 660_000 });
    await resumer.scan(ctx, queue, [], none);
    expect((await queue.getJob(resumer.jobId('r1')))?.isWaiting()).resolves.toBe(true);
  });

  test('a chat settled while its nudge waits has its job run now, to be dropped saying why', async () => {
    const ctx = testCtx();
    ctx.now = () => NOW;
    const chats = [stopped('r1', NOW + 600), stopped('r2', NOW + 600)];
    await resumer.scan(ctx, queue, chats, none);
    await resumer.scan(ctx, queue, chats, () => Promise.resolve(undefined)); // T3 can't say: both wait
    expect(await delays()).toEqual({ r1: 660_000, r2: 660_000 });
    await resumer.scan(ctx, queue, chats, settledAs({ r2: 'archived' }));
    expect(await queue.getJob(resumer.jobId('r1')).then((j) => j?.isDelayed())).toBe(true);
    expect(await queue.getJob(resumer.jobId('r2')).then((j) => j?.isWaiting())).toBe(true);
    const sent: string[] = [];
    const worker = workerOf(
      AGENT,
      [
        handle(resume, (d) =>
          resumer.runResume(ctx, d, {
            stoppedNow: () => Promise.resolve(chats),
            settled: settledAs({ r2: 'archived' }),
            send: sender(sent),
          }),
        ),
      ],
      connection(socket),
    );
    open.push(worker);
    const ns = await until(
      () => resumer.listing(queue),
      (l) => l.some((n) => n.run === 'r2' && n.state === 'dropped'),
    );
    await worker.close();
    expect(ns.find((n) => n.run === 'r2')?.note).toBe('settled: archived');
    expect(sent).toEqual([]);
  });

  test('a refused "continue" is tried again, then given up with why', async () => {
    const ctx = testCtx();
    ctx.now = () => NOW;
    await resumer.scan(ctx, queue, [stopped('r1', NOW - 100)], none);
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
          resumer.runResume(ctx, d, {
            stoppedNow: () => Promise.resolve([stopped('r1', NOW - 100)]),
            settled: none,
            send: () => Promise.resolve({ ok: false, detail: 'server down' }),
          }),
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
    await resumer.scan(ctx, queue, [stopped('r1', NOW - 100)], none);
    const sent: string[] = [];
    let asked = 0;
    const worker = workerOf(
      AGENT,
      [
        handle(resume, (d, job) =>
          resumer.runResume(ctx, d, {
            stoppedNow: () => {
              asked += 1;
              return Promise.resolve(undefined);
            },
            settled: none,
            send: sender(sent),
            later: () => resumer.postpone(job),
          }),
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
    await resumer.scan(ctx, queue, [stopped('r1', NOW + 3600)], none);
    const sent: string[] = [];
    const worker = workerOf(
      AGENT,
      [
        handle(resume, (d) =>
          resumer.runResume(ctx, d, {
            stoppedNow: () => Promise.resolve(undefined),
            settled: none,
            send: sender(sent),
          }),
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

  test("the hub's Nudge now on a settled chat sends nothing and says why", async () => {
    const ctx = testCtx();
    ctx.now = () => NOW;
    await resumer.scan(ctx, queue, [stopped('r1', NOW + 3600)], none);
    const sent: string[] = [];
    const worker = workerOf(
      AGENT,
      [
        handle(resume, (d) =>
          resumer.runResume(ctx, d, {
            stoppedNow: () => Promise.resolve([stopped('r1', NOW + 3600)]),
            settled: settledAs({ r1: 'you wrote in it since' }),
            send: sender(sent),
          }),
        ),
      ],
      connection(socket),
    );
    open.push(worker);
    expect(await resumer.nudgeNow(ctx, queue, 'r1')).toBe(
      "the chat is settled (you wrote in it since); there's nothing to send",
    );
    await worker.close();
    expect(sent).toEqual([]);
  });

  test("the hub's Nudge all sends every open one at once and says which T3 refused", async () => {
    const ctx = testCtx();
    ctx.now = () => NOW;
    await resumer.scan(
      ctx,
      queue,
      [stopped('r1', NOW + 3600), stopped('r2', NOW + 3600), stopped('r3', NOW + 3600)],
      none,
    );
    const sent: string[] = [];
    const worker = workerOf(
      AGENT,
      [
        handle(resume, (d) =>
          resumer.runResume(ctx, d, {
            stoppedNow: () => Promise.resolve(undefined),
            settled: none,
            send: sender(sent, (thread) =>
              thread === 't-r2' ? { ok: false, detail: 'busy' } : { ok: true, detail: '' },
            ),
          }),
        ),
      ],
      connection(socket),
    );
    open.push(worker);
    expect(await resumer.nudgeAll(ctx, queue, 45_000, none)).toEqual({
      continued: 2,
      refused: [{ run: 'r2', title: 'Chat r2', why: 'busy' }],
      settled: [],
    });
    expect(sent.toSorted()).toEqual(['t-r1', 't-r2', 't-r3']);
    await worker.close();
  });

  test("the hub's Nudge all leaves settled and cancelled chats alone", async () => {
    const ctx = testCtx();
    ctx.now = () => NOW;
    const chats = [stopped('r1', NOW + 3600), stopped('r2', NOW + 3600), stopped('r3', NOW + 3600)];
    await resumer.scan(ctx, queue, chats, none);
    expect(await resumer.cancel(ctx, queue, 'r3')).toBe('');
    const settled = settledAs({ r2: 'marked settled in T3' });
    const sent: string[] = [];
    const worker = workerOf(
      AGENT,
      [
        handle(resume, (d) =>
          resumer.runResume(ctx, d, { stoppedNow: () => Promise.resolve(chats), settled, send: sender(sent) }),
        ),
      ],
      connection(socket),
    );
    open.push(worker);
    expect(await resumer.nudgeAll(ctx, queue, 45_000, settled)).toEqual({
      continued: 1,
      refused: [],
      settled: [{ run: 'r2', title: 'Chat r2', why: 'marked settled in T3' }],
    });
    const ns = await until(
      () => resumer.listing(queue),
      (l) => l.find((n) => n.run === 'r2')?.state === 'dropped',
    );
    await worker.close();
    expect(sent).toEqual(['t-r1']);
    expect(Object.fromEntries(ns.map((n) => [n.run, [n.state, n.note]]))).toEqual({
      r1: ['sent', ''],
      r2: ['dropped', 'settled: marked settled in T3'],
      r3: ['cancelled', ''],
    });
  });

  test("the hub's Don't continue removes the job, and no scan adds that run again; a new stop is a new nudge", async () => {
    const ctx = testCtx();
    ctx.now = () => NOW;
    const chats = [stopped('r1', NOW + 600), stopped('r2', NOW + 600)];
    await resumer.scan(ctx, queue, chats, none);
    expect(await resumer.cancel(ctx, queue, 'r1')).toBe('');
    expect(await queue.getJob(resumer.jobId('r1'))).toBeUndefined();
    await resumer.scan(ctx, queue, chats, none);
    expect(await delays()).toEqual({ r2: 660_000 });
    const n = (await resumer.listing(queue)).find((x) => x.run === 'r1');
    expect([n?.state, n?.at, n?.title, n?.due]).toEqual(['cancelled', NOW, 'Chat r1', NOW + 660]);
    // a companion waiting out the limit in that chat hears it was cancelled; the other chat's is not
    expect(await resumer.cancelledIn(queue, 't-r1', NOW)).toEqual(['r1']);
    expect(await resumer.cancelledIn(queue, 't-r2', NOW)).toEqual([]);
    expect(await resumer.cancel(ctx, queue, 'r1')).toBe('nothing is waiting to be nudged there');
    expect(await resumer.nudgeNow(ctx, queue, 'r1')).toBe('nothing is waiting to be nudged there');
    // the same chat stopped again later: its new run is nudged
    await resumer.scan(ctx, queue, [...chats, stopped('r9', NOW + 900, NOW, 't-r1')], none);
    expect(await delays()).toEqual({ r2: 660_000, r9: 960_000 });
    // kept as long as the queue keeps a cancelled job from coming back, then forgotten
    expect((await resumer.cancelledOf(queue, NOW + CANCELLED_KEEP_MS / 1000 - 1)).size).toBe(1);
    expect((await resumer.cancelledOf(queue, NOW + CANCELLED_KEEP_MS / 1000)).size).toBe(0);
  });

  test('Undo schedules a cancelled nudge again for when it was due, or now; only a cancelled one', async () => {
    const ctx = testCtx();
    ctx.now = () => NOW;
    await resumer.scan(ctx, queue, [stopped('r1', NOW + 600), stopped('r2', NOW - 600)], none);
    expect(await resumer.cancel(ctx, queue, 'r1')).toBe('');
    expect(await resumer.cancel(ctx, queue, 'r2')).toBe('');
    ctx.now = () => NOW + 60;
    expect(await resumer.restore(ctx, queue, 'r1')).toBe('');
    expect(await resumer.restore(ctx, queue, 'r2')).toBe('');
    expect(await delays()).toEqual({ r1: 600_000, r2: 0 });
    const states = (await resumer.listing(queue)).map((n) => n.state);
    expect(states).toEqual(['scheduled', 'scheduled']);
    expect(await resumer.restore(ctx, queue, 'r1')).toBe("that nudge isn't cancelled");
    expect((await resumer.cancelledOf(queue)).size).toBe(0);
  });
});
