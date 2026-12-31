// The waits on a real Valkey (scripts/check.sh ts sets AGENTLAB_TEST_QUEUE): one wait and one delayed resume job, its
// timer, per stopped run.
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Job, Queue, Worker } from 'bullmq';
import { eq, sql } from 'drizzle-orm';
import { Effect } from 'effect';
import { CANCELLED_KEEP_MS, connection, handle, obliterateAll, queueOf, workerOf } from '@agentlab/platform/queue';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { T3Refused, T3Unreachable, type T3Client } from '@agentlab/t3';
import type { StuckSetup } from '@agentlab/t3/db/setups';
import { chats, waits as waitRows } from '#tests/support/accounts/tables.ts';
import { agentNotes } from '#backend/src/features/notify/index.ts';
import { network } from '#backend/src/core/utils/network.ts';
import { MIGRATIONS, openDatabase, type Db } from '#backend/src/core/database.ts';
import {
  CANCELLED,
  DROPPED,
  dueMsOf,
  jobId,
  KEEP_MS,
  postpone,
  resume,
  type ResumeData,
  type Stopped,
} from '#backend/src/features/waits/index.ts';
import { featuresOf, type Features, type WaitsShape } from '#tests/support/accounts/layers.ts';
import { AGENT } from '#backend/src/core/queue.ts';
import { dig, testCtx, until, type TestCtx } from '#tests/support/accounts/agent.ts';
import { writeMessages, writeRuns, writeThreads } from '#tests/support/accounts/t3-fixture.ts';

const socket = process.env['AGENTLAB_TEST_QUEUE'];
const NOW = 1_800_000_000;
const NOW_MS = NOW * SECOND_MS;
const open: (Queue | Worker)[] = [];
const closers: (() => void)[] = [];

afterAll(async () => {
  for (const q of open.toReversed()) await q.close();
});
afterEach(() => {
  mock.restore(); // an outage one test made is over for the next
  for (const close of closers.splice(0)) close();
});

// the fixtures write their times in epoch seconds (NOW); a stopped chat has them in ms
function stopped(run: string, resetsAt: number | null, at = NOW - 7200, thread?: string): Stopped {
  return {
    thread: thread ?? `t-${run}`,
    title: `Chat ${run}`,
    run,
    stopped: at * SECOND_MS,
    resets_at: resetsAt === null ? null : resetsAt * SECOND_MS,
  };
}

// T3 as the waits see it: the chats a limit stopped, why some are settled (undefined: it can't say), the "continue"s
class World {
  stopped: Stopped[] | undefined = [];
  settled: Record<string, string> | undefined = {};
  refuse = (_thread: string) => '';
  setups: StuckSetup[] | undefined = [];
  retries: string[] = [];
  sent: string[] = [];
  texts: string[] = [];
}

function t3With(ctx: TestCtx, w: World): T3Client {
  return {
    ...ctx.t3.client(),
    limited: Effect.suspend(() =>
      w.stopped
        ? Effect.succeed(w.stopped.map((s) => ({ ...s, why: s.why ?? ('limit' as const) })))
        : Effect.fail(T3Unreachable.of('down')),
    ),
    stuckSetups: Effect.suspend(() => (w.setups ? Effect.succeed(w.setups) : Effect.fail(T3Unreachable.of('down')))),
    retrySetup: (thread, run) => Effect.sync(() => void w.retries.push(`${thread} ${run}`)),
    settledRuns: (runs) =>
      Effect.suspend(() => {
        const why = w.settled;
        if (!why) return Effect.fail(T3Unreachable.of('down'));
        return Effect.succeed(Object.fromEntries(runs.flatMap((r) => (why[r] ? [[r, why[r]]] : []))));
      }),
    nudge: (thread, text) =>
      Effect.suspend(() => {
        w.sent.push(thread);
        w.texts.push(text);
        const why = w.refuse(thread);
        return why ? Effect.fail(T3Refused.of(why)) : Effect.void;
      }),
  };
}

type JobsShape = Features['waitsJobs'];

function waitsOn(queue: Queue, w: World, ctx = testCtx()): { waits: WaitsShape; jobs: JobsShape; db: Db } {
  const { db, close } = openDatabase(':memory:', MIGRATIONS.accounts);
  closers.push(close);
  const features = featuresOf(db, queue, t3With(ctx, w), ctx);
  return { waits: features.waits, jobs: features.waitsJobs, db };
}

const run = <A, E>(e: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(e);
const data = (by: ResumeData['by'] = 'schedule'): ResumeData => ({
  run: 'r1',
  thread: 't-r1',
  title: '',
  by,
  why: 'limit',
});
const later = () => Promise.reject(new Error('later'));

describe('the nudge', () => {
  test('is due a minute after the reset, or an hour and a minute after the stop when nothing says when', () => {
    expect(dueMsOf(stopped('r1', NOW - 61))).toBe(NOW_MS - 1000);
    expect(dueMsOf(stopped('r4', null, NOW - 3700))).toBe(NOW_MS - 40_000);
  });

  test('says the limit stopped the helpers too and how to pick them up, in the agent workspace', async () => {
    const ctx = testCtx({ workspace: '/root/work' });
    const { db, close } = openDatabase(':memory:', MIGRATIONS.accounts);
    closers.push(close);
    const { waits } = featuresOf(db, {} as Queue, ctx.t3.client(), ctx);
    expect(await run(waits.sayContinue('T1'))).toEqual({ ok: true, detail: '' });
    const [sent] = ctx.sh.execs;
    expect(sent?.argv).toEqual(['t3', 'thread', 'send', '--json', 'T1', '-']);
    expect(sent?.opts.cwd).toBe('/root/work');
    const text = sent?.opts.input ?? '';
    expect(text.startsWith('Continue: the usage limit')).toBe(true);
    for (const words of ['Nothing failed', 'check each helper', 'Do not take a helper']) expect(text).toContain(words);
  });

  test("reads T3's database for which of the runs are settled, and nothing for no runs", async () => {
    const ctx = testCtx();
    mkdirSync(dirname(ctx.paths.t3Db), { recursive: true });
    const at = '2026-12-01T10:00:00.000Z';
    writeThreads(ctx.paths.t3Db, [
      { id: 'gone', updated: at, deleted: '2026-12-02', createdBy: 'user' },
      { id: 'open', updated: at, deleted: null, createdBy: 'user' },
    ]);
    writeRuns(ctx.paths.t3Db, [
      { id: 'r1', thread: 'gone', status: 'failed', requested: at, completed: at },
      { id: 'r2', thread: 'open', status: 'failed', requested: at, completed: at },
    ]);
    writeMessages(ctx.paths.t3Db, []);
    const { db, close } = openDatabase(':memory:', MIGRATIONS.accounts);
    closers.push(close);
    const { waits } = featuresOf(db, {} as Queue, ctx.t3.client(), ctx);
    expect(await run(waits.settledNow(['r1', 'r2']))).toEqual({ r1: 'deleted' });
    expect(await run(waits.settledNow([]))).toEqual({});
  });

  test('T3 that cannot be read says nothing', async () => {
    const ctx = testCtx();
    mkdirSync(dirname(ctx.paths.t3Db), { recursive: true });
    writeFileSync(ctx.paths.t3Db, 'not a database');
    const { db, close } = openDatabase(':memory:', MIGRATIONS.accounts);
    closers.push(close);
    const { waits } = featuresOf(db, {} as Queue, ctx.t3.client(), ctx);
    expect(await run(waits.settledNow(['r1']))).toBeUndefined();
  });

  const waitOf = (db: Db, runId: string) => db.select().from(waitRows).where(eq(waitRows.t3RunId, runId)).get();
  const addWait = (db: Db, runId: string) =>
    db
      .insert(waitRows)
      .values({ t3RunId: runId, threadId: `t-${runId}`, stoppedMs: NOW_MS, dueMs: NOW_MS, updatedMs: NOW_MS })
      .run();
  const dataOf = (runId: string, by: ResumeData['by'] = 'schedule'): ResumeData => ({
    run: runId,
    thread: `t-${runId}`,
    title: '',
    by,
    why: 'limit',
  });

  test('is cancelled when the chat was started again some other way, and resumed while it is still stopped', async () => {
    const w = new World();
    const { jobs, db } = waitsOn({} as Queue, w);
    addWait(db, 'r1');
    addWait(db, 'r2');
    w.stopped = [];
    expect(await run(jobs.resume(dataOf('r1'), later, NOW_MS))).toEqual({ outcome: 'dropped', note: DROPPED });
    expect(waitOf(db, 'r1')?.state).toBe('cancelled');
    w.stopped = [stopped('r2', null)];
    expect(await run(jobs.resume(dataOf('r2'), later, NOW_MS))).toEqual({ outcome: 'sent' });
    expect(waitOf(db, 'r2')?.state).toBe('resumed');
    // T3 could not say which chats are stopped: a scheduled one waits, the hub's "Nudge now" is sent
    addWait(db, 'r3');
    w.stopped = undefined;
    await expect(run(jobs.resume(dataOf('r3'), later, NOW_MS))).rejects.toThrow('later');
    expect(waitOf(db, 'r3')?.state).toBe('waiting');
    expect(await run(jobs.resume(dataOf('r3', 'hub'), later, NOW_MS))).toEqual({ outcome: 'sent' });
    expect(w.sent).toEqual(['t-r2', 't-r3']);
  });

  test('a refused "continue" leaves the wait resetting, and the next try resumes it', async () => {
    const w = new World();
    const { jobs, db } = waitsOn({} as Queue, w);
    addWait(db, 'r1');
    w.stopped = [stopped('r1', null)];
    w.refuse = () => 'server down';
    await expect(run(jobs.resume(data('hub'), later, NOW_MS))).rejects.toThrow('server down');
    expect(waitOf(db, 'r1')?.state).toBe('resetting');
    w.refuse = () => '';
    expect(await run(jobs.resume(data(), later, NOW_MS))).toEqual({ outcome: 'sent' });
    expect(waitOf(db, 'r1')?.state).toBe('resumed');
  });

  test('a job run again for a wait that is over says nothing and never moves it', async () => {
    const w = new World();
    const { jobs, db } = waitsOn({} as Queue, w);
    addWait(db, 'r1');
    addWait(db, 'r2');
    w.stopped = [stopped('r1', null), stopped('r2', null)];
    await run(jobs.resume(dataOf('r1'), later, NOW_MS));
    w.stopped = [];
    await run(jobs.resume(dataOf('r2'), later, NOW_MS));
    w.stopped = [stopped('r1', null), stopped('r2', null)];
    expect(await run(jobs.resume(dataOf('r1'), later, NOW_MS))).toEqual({ outcome: 'sent' });
    expect(await run(jobs.resume(dataOf('r2'), later, NOW_MS))).toEqual({ outcome: 'dropped', note: DROPPED });
    expect([waitOf(db, 'r1')?.state, waitOf(db, 'r2')?.state]).toEqual(['resumed', 'cancelled']);
    expect(w.sent).toEqual(['t-r1']);
  });

  test('is dropped, saying why, when its chat is settled, even from the hub; waits while T3 cannot say', async () => {
    const w = new World();
    w.stopped = [stopped('r1', null)];
    const { jobs } = waitsOn({} as Queue, w);
    for (const why of ['archived', 'marked settled in T3', 'you wrote in it since', 'a later run finished']) {
      w.settled = { r1: why };
      expect(await run(jobs.resume(data('hub'), later, NOW_MS))).toEqual({
        outcome: 'dropped',
        note: `settled: ${why}`,
      });
    }
    w.settled = undefined;
    await expect(run(jobs.resume(data(), later, NOW_MS))).rejects.toThrow('later');
    expect(w.sent).toEqual([]);
  });
});

describe.skipIf(!socket)('resume jobs', () => {
  let queue: Queue;

  async function empty(): Promise<void> {
    await obliterateAll(queue);
    // the record of cancelled chats the Accounts app kept before sits beside the queue's keys too
    await (await queue.getBackend().client).del(CANCELLED);
  }

  beforeEach(async () => {
    queue = queueOf(AGENT, connection(socket));
    open.push(queue);
    await empty();
  });

  // a run left cancelled here would keep its job from being added in the next file on the agent queue (migrate's)
  afterEach(() => empty());

  async function delays(): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const job of await queue.getJobs(['delayed', 'waiting']))
      out[String(dig(job.data, 'run'))] = job.opts.delay ?? 0;
    return out;
  }

  // the agent's resume worker, on these waits
  function worker(jobs: JobsShape, wait = (job: Job) => () => postpone(job)): Worker {
    const w = workerOf(
      AGENT,
      [handle(resume, (d, job) => run(jobs.resume(d, wait(job), NOW_MS)))],
      connection(socket ?? ''),
    );
    open.push(w);
    return w;
  }

  const listing = (waits: WaitsShape, nowMs = Date.now()) => run(waits.listing(nowMs));

  test('each stopped chat gets one wait and job, due a minute after its reset; a new stop of the same chat its own', async () => {
    const w = new World();
    const { waits, db } = waitsOn(queue, w);
    w.stopped = [
      stopped('r1', NOW - 61),
      stopped('r2', NOW - 30),
      stopped('r3', NOW + 500),
      stopped('r4', null, NOW - 3700),
      stopped('r5', null, NOW - 600),
    ];
    await run(waits.scan(NOW_MS));
    await run(waits.scan(NOW_MS)); // never twice for a stopped run
    expect(await delays()).toEqual({ r1: 0, r2: 30_000, r3: 560_000, r4: 0, r5: 3_060_000 });
    expect(db.select().from(waitRows).all()).toHaveLength(5);
    w.stopped = [...w.stopped, stopped('r6', NOW + 400, NOW, 't-r1')];
    await run(waits.scan(NOW_MS));
    expect(Object.keys(await delays()).sort()).toEqual(['r1', 'r2', 'r3', 'r4', 'r5', 'r6']);
    const r3 = (await listing(waits)).find((n) => n.run === 'r3');
    expect([r3?.title, r3?.due, r3?.by, r3?.tries, r3?.state]).toEqual([
      'Chat r3',
      NOW + 560,
      'schedule',
      0,
      'scheduled',
    ]);
    expect(await run(waits.pausedUntil(NOW_MS))).toBe(NOW_MS + 30_000);
  });

  test('T3 not answering changes nothing; a chat no longer stopped has its job run now, to be dropped', async () => {
    const w = new World();
    const { waits } = waitsOn(queue, w);
    w.stopped = [stopped('r1', NOW + 600)];
    await run(waits.scan(NOW_MS));
    w.stopped = undefined;
    await run(waits.scan(NOW_MS));
    expect(await delays()).toEqual({ r1: 660_000 });
    w.stopped = [];
    await run(waits.scan(NOW_MS));
    expect(await queue.getJob(jobId('r1')).then((j) => j?.isWaiting())).toBe(true);
  });

  test('a chat settled while its nudge waits has its job run now, to be dropped saying why', async () => {
    const w = new World();
    const { waits, jobs } = waitsOn(queue, w);
    w.stopped = [stopped('r1', NOW + 600), stopped('r2', NOW + 600)];
    await run(waits.scan(NOW_MS));
    w.settled = undefined; // T3 can't say: both wait
    await run(waits.scan(NOW_MS));
    expect(await delays()).toEqual({ r1: 660_000, r2: 660_000 });
    w.settled = { r2: 'archived' };
    await run(waits.scan(NOW_MS));
    expect(await queue.getJob(jobId('r1')).then((j) => j?.isDelayed())).toBe(true);
    expect(await queue.getJob(jobId('r2')).then((j) => j?.isWaiting())).toBe(true);
    const busy = worker(jobs);
    const ns = await until(
      () => listing(waits),
      (l) => l.some((n) => n.run === 'r2' && n.state === 'dropped'),
    );
    await busy.close();
    expect(ns.find((n) => n.run === 'r2')?.note).toBe('settled: archived');
    expect(w.sent).toEqual([]);
  });

  test('a refused "continue" is tried again, then given up with why', async () => {
    const w = new World();
    const { waits, jobs } = waitsOn(queue, w);
    w.stopped = [stopped('r1', NOW - 100)];
    await run(waits.scan(NOW_MS));
    const job = await queue.getJob(jobId('r1'));
    await job?.remove();
    await queue.add(
      resume.name,
      { ...(job?.data as object) },
      {
        jobId: jobId('r1'),
        attempts: 5,
        backoff: { type: 'fixed', delay: 10 },
      },
    );
    w.refuse = () => 'server down';
    const busy = worker(jobs);
    const [n] = await until(
      () => listing(waits),
      (ns) => ns[0]?.state === 'gave_up',
    );
    await busy.close();
    expect([n?.state, n?.tries, n?.note]).toEqual(['gave_up', 5, 'server down']);
    // what is over is shown three days, then forgotten
    expect(await listing(waits, Date.now() + KEEP_MS + 1000)).toEqual([]);
  });

  test('while T3 cannot say which chats are stopped, a due job waits for the next scan without using a try', async () => {
    const w = new World();
    const { waits, jobs } = waitsOn(queue, w);
    w.stopped = [stopped('r1', NOW - 100)];
    await run(waits.scan(NOW_MS));
    w.stopped = undefined;
    const busy = worker(jobs);
    const job = await until(
      () => queue.getJob(jobId('r1')),
      (j) => j?.delay !== undefined && j.delay > 0,
    );
    await busy.close();
    expect(await job?.getState()).toBe('delayed');
    expect([job?.attemptsMade, w.sent]).toEqual([0, []]);
    expect((await listing(waits))[0]?.state).toBe('scheduled');
  });

  test("the hub's Nudge now sends a scheduled or failed one at once, and only those", async () => {
    const w = new World();
    const { waits, jobs, db } = waitsOn(queue, w);
    w.stopped = [stopped('r1', NOW + 3600)];
    await run(waits.scan(NOW_MS));
    w.stopped = undefined;
    const busy = worker(jobs);
    expect(await run(waits.nudgeNow('r1', NOW_MS))).toBe('');
    const [n] = await listing(waits);
    expect([w.sent, n?.state, n?.by]).toEqual([['t-r1'], 'sent', 'hub']);
    expect(db.select().from(waitRows).get()).toMatchObject({ dueMs: NOW_MS, state: 'resumed' });
    expect(await run(waits.nudgeNow('r1', NOW_MS))).toBe('nothing is waiting to be nudged there');
    expect(await run(waits.nudgeNow('nope', NOW_MS))).toBe('nothing is waiting to be nudged there');
    await busy.close();
  });

  test("the hub's Nudge now on a settled chat sends nothing and says why", async () => {
    const w = new World();
    const { waits, jobs } = waitsOn(queue, w);
    w.stopped = [stopped('r1', NOW + 3600)];
    await run(waits.scan(NOW_MS));
    w.settled = { r1: 'you wrote in it since' };
    const busy = worker(jobs);
    expect(await run(waits.nudgeNow('r1', NOW_MS))).toBe(
      "the chat is settled (you wrote in it since); there's nothing to send",
    );
    await busy.close();
    expect(w.sent).toEqual([]);
  });

  test("the hub's Nudge all sends every open one at once and says which T3 refused", async () => {
    const w = new World();
    const { waits, jobs } = waitsOn(queue, w);
    w.stopped = [stopped('r1', NOW + 3600), stopped('r2', NOW + 3600), stopped('r3', NOW + 3600)];
    await run(waits.scan(NOW_MS));
    w.stopped = undefined;
    w.refuse = (thread) => (thread === 't-r2' ? 'busy' : '');
    const busy = worker(jobs);
    expect(await run(waits.nudgeAll(Date.now(), 45_000))).toEqual({
      continued: 2,
      refused: [{ run: 'r2', title: 'Chat r2', why: 'busy' }],
      settled: [],
    });
    expect(w.sent.toSorted()).toEqual(['t-r1', 't-r2', 't-r3']);
    await busy.close();
  });

  test("the hub's Nudge all leaves settled and cancelled chats alone", async () => {
    const w = new World();
    const { waits, jobs } = waitsOn(queue, w);
    w.stopped = [stopped('r1', NOW + 3600), stopped('r2', NOW + 3600), stopped('r3', NOW + 3600)];
    await run(waits.scan(NOW_MS));
    expect(await run(waits.cancel('r3', 'the owner', NOW_MS))).toBe('');
    w.settled = { r2: 'marked settled in T3' };
    const busy = worker(jobs);
    expect(await run(waits.nudgeAll(Date.now(), 45_000))).toEqual({
      continued: 1,
      refused: [],
      settled: [{ run: 'r2', title: 'Chat r2', why: 'marked settled in T3' }],
    });
    const ns = await until(
      () => listing(waits),
      (l) => l.find((n) => n.run === 'r2')?.state === 'dropped',
    );
    await busy.close();
    expect(w.sent).toEqual(['t-r1']);
    expect(Object.fromEntries(ns.map((n) => [n.run, [n.state, n.note]]))).toEqual({
      r1: ['sent', ''],
      r2: ['dropped', 'settled: marked settled in T3'],
      r3: ['cancelled', ''],
    });
  });

  test("the hub's Don't continue removes the job, and no scan adds that run again; a new stop is a new nudge", async () => {
    const w = new World();
    const { waits, db } = waitsOn(queue, w);
    w.stopped = [stopped('r1', NOW + 600), stopped('r2', NOW + 600)];
    await run(waits.scan(NOW_MS));
    expect(await run(waits.cancel('r1', 'the owner', NOW_MS))).toBe('');
    expect(await queue.getJob(jobId('r1'))).toBeUndefined();
    await run(waits.scan(NOW_MS));
    expect(await delays()).toEqual({ r2: 660_000 });
    const n = (await listing(waits, NOW_MS)).find((x) => x.run === 'r1');
    expect([n?.state, n?.at, n?.title, n?.due]).toEqual(['cancelled', NOW, 'Chat r1', NOW + 660]);
    // the cancelled wait still holds the agent's limit until it lifts
    expect(await run(waits.pausedUntil(NOW_MS))).toBe(NOW_MS + 660_000);
    // a companion waiting out the limit in that chat hears it was cancelled; the other chat's is not
    expect(await run(waits.cancelledIn('t-r1', NOW_MS))).toEqual(['r1']);
    expect(await run(waits.cancelledIn('t-r2', NOW_MS))).toEqual([]);
    expect(await run(waits.cancel('r1', 'the owner', NOW_MS))).toBe('nothing is waiting to be nudged there');
    expect(await run(waits.nudgeNow('r1', NOW_MS))).toBe('nothing is waiting to be nudged there');
    // the same chat stopped again later: its new run is nudged
    w.stopped = [...w.stopped, stopped('r9', NOW + 900, NOW, 't-r1')];
    await run(waits.scan(NOW_MS));
    expect(await delays()).toEqual({ r2: 660_000, r9: 960_000 });
    // a cancelled run whose chat went on: its wait is over
    w.stopped = [stopped('r2', NOW + 600)];
    await run(waits.scan(NOW_MS));
    expect(
      db
        .select()
        .from(waitRows)
        .all()
        .find((r) => r.t3RunId === 'r1')?.state,
    ).toBe('cancelled');
    // kept as long as the queue keeps a cancelled job from coming back, then forgotten
    expect((await run(waits.cancelledOf(NOW_MS + CANCELLED_KEEP_MS - 1000))).size).toBe(1);
    expect((await run(waits.cancelledOf(NOW_MS + CANCELLED_KEEP_MS))).size).toBe(0);
  });

  test('Undo schedules a cancelled nudge again for when it was due, or now; only a cancelled one', async () => {
    const w = new World();
    const { waits } = waitsOn(queue, w);
    w.stopped = [stopped('r1', NOW + 600), stopped('r2', NOW - 600)];
    await run(waits.scan(NOW_MS));
    expect(await run(waits.cancel('r1', 'the owner', NOW_MS))).toBe('');
    expect(await run(waits.cancel('r2', 'the owner', NOW_MS))).toBe('');
    expect(await run(waits.restore('r1', NOW_MS + 60_000))).toBe('');
    expect(await run(waits.restore('r2', NOW_MS + 60_000))).toBe('');
    expect(await delays()).toEqual({ r1: 600_000, r2: 0 });
    const states = (await listing(waits, NOW_MS)).map((n) => n.state);
    expect(states).toEqual(['scheduled', 'scheduled']);
    expect(await run(waits.restore('r1', NOW_MS))).toBe("that nudge isn't cancelled");
    expect((await run(waits.cancelledOf(NOW_MS))).size).toBe(0);
  });

  const passingStop = (run: string, why: 'retry' | 'signin', at = NOW, thread = 't'): Stopped => ({
    ...stopped(run, null, at, thread),
    why,
  });
  const states = (db: Db) =>
    Object.fromEntries(
      db
        .select()
        .from(waitRows)
        .all()
        .map((r) => [r.t3RunId, r.state]),
    );
  const notes = (db: Db) => db.select().from(agentNotes).all();
  const passed = (run: string, why: 'retry' | 'signin'): ResumeData => ({ ...data(), run, thread: 't', why });
  const chat = (db: Db, threadId: string, extra: { runId?: string; companionId?: string }) => {
    db.run(sql`pragma foreign_keys = off`); // the chat without its Docket run's row
    db.insert(chats)
      .values({ threadId, purpose: extra.runId ? 'work' : 'bridge', createdMs: NOW_MS, ...extra })
      .run();
  };

  test('a busy model is continued after 30 s, 90 s and 3 min, then left, saying so once', async () => {
    const w = new World();
    const { waits, jobs, db } = waitsOn(queue, w);
    for (const [id, delay] of [
      ['r1', 30_000],
      ['r2', 90_000],
      ['r3', 180_000],
    ] as const) {
      w.stopped = [passingStop(id, 'retry')];
      await run(waits.scan(NOW_MS));
      expect((await delays())[id]).toBe(delay);
      await (await queue.getJob(jobId(id)))?.remove();
      expect(await run(jobs.resume(passed(id, 'retry'), later, NOW_MS))).toEqual({ outcome: 'sent' });
    }
    w.stopped = [passingStop('r4', 'retry')];
    await run(waits.scan(NOW_MS));
    await run(waits.scan(NOW_MS));
    expect(await delays()).toEqual({});
    expect(w.texts).toEqual(['continue', 'continue', 'continue']);
    expect(notes(db).map((n) => [n.thread, n.text])).toEqual([
      ['t', 'Gave up on “Chat r4”: the model stayed busy. Write "continue" in it to try again.'],
    ]);
    expect(await run(waits.pausedUntil(NOW_MS))).toBeUndefined();
    expect(await run(waits.listing(NOW_MS))).toEqual([]);
  });

  test('a busy model’s stop first noticed over an hour later is left alone', async () => {
    const w = new World();
    const { waits, db } = waitsOn(queue, w);
    w.stopped = [passingStop('r1', 'retry')];
    await run(waits.scan(NOW_MS + 2 * 3_600_000));
    expect(await delays()).toEqual({});
    expect(states(db)).toEqual({});
    expect(notes(db)).toEqual([]);
  });

  const cutStop = (run: string, thread = 't'): Stopped => ({
    ...stopped(run, null, NOW, thread),
    why: 'offline',
    helpers: ['“Look at the logs” (thread h1)'],
  });
  const cutData = (run: string): ResumeData => ({ ...data(), run, thread: 't', why: 'offline' });

  for (const [length, outageMs] of [
    ['30 minutes', 30 * 60_000],
    ['3 hours', 3 * 3_600_000],
  ] as const) {
    test(`a turn cut by ${length} without internet is continued once, after the return`, async () => {
      const online = spyOn(network, 'online').mockResolvedValue(false);
      const w = new World();
      const { waits, jobs, db } = waitsOn(queue, w);
      w.stopped = [cutStop('r1')];
      await run(waits.scan(NOW_MS));
      await run(waits.scan(NOW_MS + outageMs - 60_000));
      await expect(run(jobs.resume(cutData('r1'), later, NOW_MS + outageMs - 1000))).rejects.toThrow('later');
      expect([w.sent, states(db)]).toEqual([[], { r1: 'waiting' }]);
      online.mockResolvedValue(true);
      expect(await run(jobs.resume(cutData('r1'), later, NOW_MS + outageMs))).toEqual({ outcome: 'sent' });
      expect(await run(jobs.resume(cutData('r1'), later, NOW_MS + outageMs))).toEqual({ outcome: 'sent' });
      await run(waits.scan(NOW_MS + outageMs));
      expect(w.sent).toEqual(['t']);
      expect(w.texts[0]).toStartWith('Continue: the internet of this machine was down from');
      expect(w.texts[0]).toContain('“Look at the logs” (thread h1)');
    });
  }

  test('a cut chat that was settled meanwhile is left alone, and one still cut after a day is given up', async () => {
    const online = spyOn(network, 'online').mockResolvedValue(false);
    const w = new World();
    const { waits, jobs, db } = waitsOn(queue, w);
    w.stopped = [cutStop('r1'), cutStop('r2', 'other')];
    await run(waits.scan(NOW_MS));
    w.settled = { r1: 'archived' };
    online.mockResolvedValue(true);
    expect(await run(jobs.resume(cutData('r1'), later, NOW_MS + 60_000))).toEqual({
      outcome: 'dropped',
      note: 'settled: archived',
    });
    online.mockResolvedValue(false);
    const gave = await run(jobs.resume({ ...cutData('r2'), thread: 'other' }, later, NOW_MS + 86_400_000));
    expect(gave).toEqual({ outcome: 'dropped', note: 'the internet stayed down' });
    expect([w.sent, states(db)]).toEqual([[], { r1: 'cancelled', r2: 'cancelled' }]);
  });

  test('chats cut by an outage come back a few at a time', async () => {
    spyOn(network, 'online').mockResolvedValue(true);
    const w = new World();
    const { jobs, db } = waitsOn(queue, w);
    const runs = ['r1', 'r2', 'r3', 'r4'];
    const kept = runs.map((id) => ({ t3RunId: id, threadId: `t-${id}`, why: 'offline' as const }));
    db.insert(waitRows)
      .values(kept.map((k) => ({ ...k, stoppedMs: NOW_MS, dueMs: NOW_MS, updatedMs: NOW_MS })))
      .run();
    w.stopped = runs.map((id) => cutStop(id, `t-${id}`));
    const resumeAt = (id: string, at: number) =>
      run(jobs.resume({ ...cutData(id), thread: `t-${id}` }, later, at)).then(
        (o) => o.outcome,
        () => 'later',
      );
    const first: string[] = [];
    for (const id of runs) first.push(await resumeAt(id, NOW_MS));
    expect(first).toEqual(['sent', 'sent', 'sent', 'later']);
    expect(await resumeAt('r4', NOW_MS + 30_000)).toBe('sent');
  });

  test('an expired sign-in is continued once the agent is signed in again', async () => {
    const w = new World();
    const ctx = testCtx();
    const { waits, jobs } = waitsOn(queue, w, ctx);
    w.stopped = [passingStop('r1', 'signin')];
    await run(waits.scan(NOW_MS));
    await run(waits.scan(NOW_MS));
    expect(await delays()).toEqual({ r1: 86_400_000 });
    mkdirSync(dirname(ctx.paths.claudeCredentials), { recursive: true });
    writeFileSync(ctx.paths.claudeCredentials, 'x');
    utimesSync(ctx.paths.claudeCredentials, NOW + 60, NOW + 60);
    await run(waits.scan(NOW_MS));
    expect(await queue.getJob(jobId('r1')).then((j) => j?.isWaiting())).toBe(true);
    expect(await run(jobs.resume(passed('r1', 'signin'), later, NOW_MS))).toEqual({ outcome: 'sent' });
    expect(w.texts[0]).toStartWith("Continue: the agent's model sign-in had expired");
  });

  test('a sign-in nobody renews is given up after a day, saying so once', async () => {
    const w = new World();
    const { waits, jobs, db } = waitsOn(queue, w);
    w.stopped = [passingStop('r1', 'signin')];
    await run(waits.scan(NOW_MS));
    const gave = await run(jobs.resume(passed('r1', 'signin'), later, NOW_MS + 86_400_000));
    expect(gave).toEqual({ outcome: 'dropped', note: 'nobody signed in again' });
    await run(waits.scan(NOW_MS));
    expect(w.sent).toEqual([]);
    expect(states(db)).toEqual({ r1: 'cancelled' });
    expect(notes(db)).toHaveLength(1);
  });

  test("a chat agentlab drives is left to it; a companion's is continued, and its companion tells of it", async () => {
    const w = new World();
    const { waits, jobs, db } = waitsOn(queue, w);
    chat(db, 'docket', { runId: 'run-1' });
    chat(db, 'leafy', { companionId: 'leafy' });
    w.stopped = [passingStop('r1', 'retry', NOW, 'docket'), passingStop('r2', 'signin', NOW, 'leafy')];
    await run(waits.scan(NOW_MS));
    expect(Object.keys(await delays())).toEqual(['r2']);
    await run(jobs.resume({ ...passed('r2', 'signin'), thread: 'leafy' }, later, NOW_MS + 86_400_000));
    expect(notes(db)).toEqual([]);
  });

  test('a companion with retrying off has no "continue" said for its failed run', async () => {
    const w = new World();
    const { waits, db } = waitsOn(queue, w);
    w.stopped = [passingStop('r1', 'retry')];
    await run(waits.scan(NOW_MS));
    await run(waits.noRetry('t', NOW_MS));
    await run(waits.scan(NOW_MS));
    expect(await delays()).toEqual({});
    expect(states(db)).toEqual({ r1: 'cancelled' });
    expect(notes(db)).toEqual([]);
  });

  const stuck = (failed = NOW_MS, run = 's1'): StuckSetup => ({
    thread: 't',
    title: 'Big repo',
    run,
    requested: NOW_MS - 60_000,
    failed,
  });
  const retry = (failed: number): ResumeData => ({ ...data(), run: `s1:setup:${failed}`, thread: 't', why: 'setup' });

  test('a failed worktree setup is retried after 30 s, and nothing more is said once it works', async () => {
    const w = new World();
    const { waits, jobs, db } = waitsOn(queue, w);
    w.setups = [stuck()];
    await run(waits.scan(NOW_MS));
    await run(waits.scan(NOW_MS)); // one wait per failed try
    expect(await delays()).toEqual({ [`s1:setup:${NOW_MS}`]: 30_000 });
    expect(await run(jobs.resume(retry(NOW_MS), later, NOW_MS + 30_000))).toEqual({ outcome: 'sent' });
    w.setups = [];
    await run(waits.scan(NOW_MS + 60_000));
    expect(w.retries).toEqual(['t s1']);
    expect(w.sent).toEqual([]); // no "continue": T3 starts the run itself
    expect(states(db)).toEqual({ [`s1:setup:${NOW_MS}`]: 'resumed' });
    expect(notes(db)).toEqual([]);
  });

  test('a setup that keeps failing is retried after 30 s, 2 min and 10 min, then left, saying so once', async () => {
    const w = new World();
    const { waits, jobs, db } = waitsOn(queue, w);
    let at = NOW_MS;
    for (const delay of [30_000, 120_000, 600_000]) {
      w.setups = [stuck(at)];
      await run(waits.scan(at));
      expect((await delays())[`s1:setup:${at}`]).toBe(delay);
      await run(jobs.resume(retry(at), later, at + delay));
      at += delay + 10_000;
    }
    w.setups = [stuck(at)];
    await run(waits.scan(at));
    await run(waits.scan(at + 60_000));
    expect((await delays())[`s1:setup:${at}`]).toBeUndefined();
    w.setups = [stuck(at + 90_000)]; // the owner's own Retry failed too
    await run(waits.scan(at + 90_000));
    expect(w.retries).toHaveLength(3);
    expect(notes(db).map((n) => n.text)).toEqual([
      'Gave up on “Big repo”: its worktree setup kept failing. Open it and press Retry, or choose another workspace.',
    ]);
  });

  test('a setup the person retried or moved meanwhile is left alone; T3 unable to say changes nothing', async () => {
    const w = new World();
    const { waits, jobs, db } = waitsOn(queue, w);
    w.setups = [stuck()];
    await run(waits.scan(NOW_MS));
    w.setups = undefined;
    await run(waits.scan(NOW_MS));
    expect(states(db)).toEqual({ [`s1:setup:${NOW_MS}`]: 'waiting' });
    w.setups = [];
    expect(await run(jobs.resume(retry(NOW_MS), later, NOW_MS))).toEqual({ outcome: 'dropped', note: DROPPED });
    expect(w.retries).toEqual([]);
  });

  test('a setup that failed long before it was first seen is never touched', async () => {
    const w = new World();
    const { waits, db } = waitsOn(queue, w);
    w.setups = [stuck(NOW_MS - 7 * 86_400_000)];
    await run(waits.scan(NOW_MS));
    expect(await delays()).toEqual({});
    expect(states(db)).toEqual({});
  });

  test('a wait nothing will run any more is over after the first scan; one kept for an old stop goes on', async () => {
    const w = new World();
    const { waits, db } = waitsOn(queue, w);
    const weeks = NOW_MS - 14 * 86_400_000;
    const row = (t3RunId: string, dueMs: number) =>
      db
        .insert(waitRows)
        .values({ t3RunId, threadId: `t-${t3RunId}`, stoppedMs: weeks, dueMs, updatedMs: weeks })
        .run();
    row('stuck', weeks);
    row('done', weeks);
    row('weekly', NOW_MS + 3_600_000);
    await queue.add(resume.name, { ...data(), run: 'done', thread: 't-done' }, { jobId: jobId('done') });
    await queue.add(
      resume.name,
      { ...data(), run: 'weekly', thread: 't-weekly' },
      { jobId: jobId('weekly'), delay: 3_600_000 },
    );
    const finishing = workerOf(AGENT, [handle(resume, () => Promise.resolve({}))], connection(socket ?? ''));
    open.push(finishing);
    await until(
      () => queue.getJob(jobId('done')).then((j) => j?.isCompleted()),
      (done) => done === true,
    );
    await finishing.close();
    await run(waits.scan(NOW_MS));
    expect(states(db)).toEqual({ stuck: 'cancelled', done: 'cancelled', weekly: 'waiting' });
    expect(await delays()).toEqual({ weekly: 3_600_000 });
  });

  test('no wait is made for a job that already finished', async () => {
    const w = new World();
    const { waits, db } = waitsOn(queue, w);
    const old = { run: 'r1', thread: 't', title: '', stopped: NOW, resetsAt: null, due: NOW, by: 'schedule' };
    await queue.add(resume.name, old, { jobId: jobId('r1') });
    const finishing = workerOf(AGENT, [handle(resume, () => Promise.resolve({}))], connection(socket ?? ''));
    open.push(finishing);
    await until(
      () => queue.getJob(jobId('r1')).then((j) => j?.isCompleted()),
      (done) => done === true,
    );
    await finishing.close();
    expect(await run(waits.adoptJobs(NOW_MS))).toBe(0);
    expect(states(db)).toEqual({});
  });

  test('the cancelled nudges and resume jobs of before become waits, once', async () => {
    const w = new World();
    const { waits, db } = waitsOn(queue, w);
    const old = (run: string, due: number) => ({
      run,
      thread: `t-${run}`,
      title: `Chat ${run}`,
      stopped: NOW - 7200,
      resetsAt: null,
      due,
      by: 'schedule',
    });
    await queue.add(resume.name, old('r1', NOW + 60), { jobId: jobId('r1'), delay: 60_000 });
    const client = await queue.getBackend().client;
    await client.hset(CANCELLED, { r2: JSON.stringify({ data: old('r2', NOW + 120), at: NOW }) });
    expect(await run(waits.carryOverCancelled)).toBe(1);
    expect(await client.hgetall(CANCELLED)).toEqual({});
    expect(await run(waits.adoptJobs(NOW_MS))).toBe(2);
    expect(await run(waits.adoptJobs(NOW_MS))).toBe(0);
    const rows = db.select().from(waitRows).orderBy(waitRows.t3RunId).all();
    expect(rows.map((r) => [r.t3RunId, r.dueMs, r.state])).toEqual([
      ['r1', (NOW + 60) * 1000, 'waiting'],
      ['r2', (NOW + 120) * 1000, 'waiting'],
    ]);
    expect(await run(waits.cancelledIn('t-r2', NOW_MS))).toEqual(['r2']);
  });
});
