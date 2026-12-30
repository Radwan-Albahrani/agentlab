// The host queue on a real Valkey (scripts/check.sh ts sets AGENTLAB_TEST_QUEUE): ids that make adding twice a no-op,
// schedules that follow the cluster, a manage job from the hub's call to agentctl's answer, and its state on the API.
import { afterAll, describe, expect, test } from 'bun:test';
import { appendFileSync, writeFileSync } from 'node:fs';
import { connection, queueOf, recoverStalled, resumeOf, STALLED, workerOf } from '@agentlab/platform/queue';
import type { Queue, Worker } from 'bullmq';
import { Effect } from 'effect';
import { hostApp, watchRuntime } from '#backend/src/entry/host.ts';
import { BUILDS, CHORES, HOST, NETWORK, REQUESTS } from '#backend/src/features/jobs/utils/defs.ts';
import { clearFailedOnStart, enqueueOf, newId, type Queues } from '#backend/src/features/jobs/utils/enqueue.ts';
import { listSchedules, previewCleanup, runNow, syncSchedules } from '#backend/src/features/jobs/utils/schedules.ts';
import { fakeHost, handlers, type Fake } from '#tests/backend/support/host/helpers.ts';

const socket = process.env['AGENTLAB_TEST_QUEUE'];
const open: (Queue | Worker)[] = [];

afterAll(async () => {
  for (const q of open.toReversed()) await q.close();
});

// The four host queues, emptied (each check run has a Valkey of its own; the tests here run one after another).
async function queues(): Promise<Queues> {
  const conn = connection(socket);
  const out = {
    [HOST]: queueOf(HOST, conn),
    [REQUESTS]: queueOf(REQUESTS, conn),
    [CHORES]: queueOf(CHORES, conn),
    [NETWORK]: queueOf(NETWORK, conn),
    [BUILDS]: queueOf(BUILDS, conn),
  };
  for (const q of Object.values(out)) {
    open.push(q);
    await q.obliterate({ force: true });
    for (const s of await q.getJobSchedulers()) await q.removeJobScheduler(s.key);
  }
  return out;
}

async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (ok(value) || Date.now() > end) return value;
    await Bun.sleep(50);
  }
}

test('job ids are in order and never reused', () => {
  const a = newId('manage', 1);
  const b = newId('manage', 2);
  expect(a < b).toBe(true);
  expect(newId('manage', 1)).not.toBe(a);
  expect(a).toMatch(/^manage-1-[0-9a-f]{8}$/);
});

describe.skipIf(!socket)('on Valkey', () => {
  test("an agent's request is one job however often it is added; a cleanup waits once", async () => {
    const q = await queues();
    const enqueue = enqueueOf(q);
    const request = { id: '1764720000000-0a0b0c0d', companion: 'helper', at: 1, action: 'restart' as const };
    const one = await enqueue.request('sara', request);
    const two = await enqueue.request('sara', request);
    expect(one).toEqual(two);
    expect(await q[REQUESTS].count()).toBe(1);
    await enqueue.janitor('disk at 92%');
    await enqueue.janitor('disk at 93%');
    expect(await q[CHORES].count()).toBe(1);
    // an agent's isolation never waits behind a long cleanup or upgrade: a queue of its own
    const fix = { container: 'agent-x', service: 'agent', connect: [], disconnect: ['coolify'], agent: 'sara' };
    expect((await enqueue.joinNetworks(fix)).queue).toBe(NETWORK);
    await enqueue.joinNetworks(fix);
    expect(await q[NETWORK].count()).toBe(1);
  });

  test("schedules follow the cluster's times, and one runs now on demand", async () => {
    const q = await queues();
    const fake = fakeHost();
    const cfg = {
      ...fake.cfg,
      timezone: 'Asia/Riyadh',
      backups: { ...fake.cfg.backups, enabled: true, time: '02:15' },
      updates: { ...fake.cfg.updates, agentlab: 'daily' as const, time: '04:00' },
    };
    await syncSchedules(q, cfg);
    const names = (await listSchedules(q, cfg)).map((s) => [s.name, s.pattern, typeof s.next]);
    expect(names).toEqual([
      ['janitor', '30 4,16 * * *', 'number'],
      ['backup', '15 2 * * *', 'number'],
      ['update', '0 4 * * *', 'number'],
      ['deps-upgrade', '15 5 * * *', 'number'],
    ]);
    const off = { ...cfg, backups: { ...cfg.backups, enabled: false } };
    await syncSchedules(q, off);
    expect((await listSchedules(q, off)).map((s) => s.name)).toEqual(['janitor', 'update', 'deps-upgrade']);
    expect(await q[HOST].getJobScheduler('backup')).toBeUndefined();
    const now = await runNow(q, off, 'janitor');
    expect(now.queue).toBe(CHORES);
    expect((await q[CHORES].getJob(now.id))?.data).toEqual({ why: 'from the hub' });
  });

  // The host's cleanup worker, each run held until the test lets it end.
  function cleaner(fake: Fake) {
    const runs: { cmd: string; end: () => void }[] = [];
    let now = 0;
    let most = 0;
    fake.answer = (cmd) =>
      new Promise((resolve) => {
        most = Math.max(most, (now += 1));
        runs.push({
          cmd: cmd.slice(cmd.indexOf('janitor')).join(' '),
          end: () => {
            now -= 1;
            resolve({ code: 0, out: 'result: {"report":[],"freed":0}\n' });
          },
        });
      });
    const all = handlers(fake.host, { main: 'main.ts', cleanupLookMs: 20 }).filter((h) => h.def.queue === CHORES);
    open.push(workerOf(CHORES, all, connection(socket), { concurrency: 2 }));
    return { runs, most: () => most };
  }

  const started = (worker: { runs: unknown[] }, n: number) =>
    until(
      () => Promise.resolve(worker.runs.length),
      (got) => got === n,
    );

  const states = (q: Queues, ...ids: string[]) =>
    until(
      async () => Promise.all(ids.map(async (id) => (await q[CHORES].getJob(id))?.getState())),
      (got) => got.every((s) => s === 'completed'),
    );

  test('a cleanup asked for again joins the one waiting or running, whoever asks', async () => {
    const q = await queues();
    const fake = fakeHost();
    const enqueue = enqueueOf(q);
    await syncSchedules(q, fake.cfg);
    const first = await enqueue.janitor('disk at 92%'); // not the schedule's next run, which is not due
    expect((await q[CHORES].getJob(first.id))?.data).toEqual({ why: 'disk at 92%' });
    expect(await runNow(q, fake.cfg, 'janitor')).toEqual(first);
    expect(await previewCleanup(q)).toEqual(first);
    const worker = cleaner(fake);
    await started(worker, 1);
    expect(await runNow(q, fake.cfg, 'janitor')).toEqual(first);
    expect(await previewCleanup(q)).toEqual(first);
    // the schedule's own job is added by BullMQ: it joins when it runs
    const scheduled = await q[CHORES].add('janitor', { why: 'scheduled' }, { timestamp: 1 });
    expect(await states(q, scheduled.id ?? '')).toEqual(['completed']);
    expect(worker.runs).toHaveLength(1);
    worker.runs[0]?.end();
    expect(await states(q, first.id)).toEqual(['completed']);
    await open.pop()?.close();
  });

  test('a disk alert during a cleanup gets one more after it, never two at once', async () => {
    const q = await queues();
    const fake = fakeHost();
    const enqueue = enqueueOf(q);
    const worker = cleaner(fake);
    const first = await enqueue.janitor('disk at 80%');
    await started(worker, 1);
    await Bun.sleep(5); // asked after the running one started
    const next = await enqueue.janitor('disk at 90%');
    expect(next.id).not.toBe(first.id);
    expect(await enqueue.janitor('WSL disk at 92%')).toEqual(next);
    expect(await runNow(q, fake.cfg, 'janitor')).toEqual(next);
    await until(
      async () => (await q[CHORES].getJob(next.id))?.getState(),
      (s) => s === 'delayed',
    );
    expect(worker.runs).toHaveLength(1);
    worker.runs[0]?.end();
    await started(worker, 2);
    worker.runs[1]?.end();
    expect(await states(q, first.id, next.id)).toEqual(['completed', 'completed']);
    expect(worker.runs.map((r) => r.cmd)).toEqual(['janitor --why disk at 80%', 'janitor --why disk at 90%']);
    expect(worker.most()).toBe(1);
    await open.pop()?.close();
  });

  // A cleanup added and failed for `reason`, as BullMQ leaves one whose worker kept going away.
  async function failedCleanup(q: Queues, reason: string): Promise<string> {
    const job = await q[CHORES].add('janitor', { why: 'WSL disk at 80%' }, { attempts: 1 });
    const breaks = handlers(fakeHost().host)
      .filter((h) => h.def.name === 'janitor')
      .map((h) => ({ def: h.def, run: () => Promise.reject(new Error(reason)) }));
    const worker = workerOf(CHORES, breaks, connection(socket));
    await until(
      () => job.getState(),
      (s) => s === 'failed',
    );
    await worker.close();
    return job.id ?? '';
  }

  test('a cleanup stopped by restarts goes back in line however often', async () => {
    const q = await queues();
    const id = await failedCleanup(q, STALLED);
    const resume = resumeOf(handlers(fakeHost().host));
    for (let restart = 0; restart < 4; restart += 1) {
      expect(await recoverStalled(q[CHORES], resume)).toEqual([id]);
      const job = await q[CHORES].getJob(id);
      expect(await job?.getState()).toBe('waiting');
      const dies = workerOf(
        CHORES,
        handlers(fakeHost().host)
          .filter((h) => h.def.name === 'janitor')
          .map((h) => ({ def: h.def, run: () => Promise.reject(new Error(STALLED)) })),
        connection(socket),
      );
      await until(
        async () => (await q[CHORES].getJob(id))?.getState(),
        (s) => s === 'failed',
      );
      await dies.close();
    }
  });

  test('an old failed cleanup is gone once a later one is asked for or runs', async () => {
    const q = await queues();
    await failedCleanup(q, 'it broke');
    await enqueueOf(q).janitor('disk at 90%');
    expect(await q[CHORES].getFailed()).toEqual([]);
    await q[CHORES].obliterate({ force: true });
    await failedCleanup(q, 'it broke');
    const fake = fakeHost();
    const worker = cleaner(fake);
    const running = open.at(-1) as Worker;
    clearFailedOnStart(running, q[CHORES]);
    await q[CHORES].add('janitor', { why: 'scheduled' });
    await started(worker, 1);
    expect(
      await until(
        () => q[CHORES].getFailed(),
        (f) => !f.length,
      ),
    ).toEqual([]);
    worker.runs[0]?.end();
    await open.pop()?.close();
  });

  test("the hub's manage call runs agentctl in its unit; agentctl's no is the failed job's reason, and Retry runs it again", async () => {
    const q = await queues();
    const fake: Fake = fakeHost();
    let answer = { code: 1, text: 'error: idris is busy\n' };
    fake.answer = (cmd) => {
      if (cmd[0] === 'systemd-run') {
        const log = cmd.find((c) => c.startsWith('StandardOutput=append:'))?.slice('StandardOutput=append:'.length);
        appendFileSync(log ?? '', answer.text);
        writeFileSync(cmd[cmd.indexOf('-c') + 2] ?? '', `${answer.code}\n`);
      }
      return { code: 0, out: '' };
    };
    fake.host = { ...fake.host, enqueue: enqueueOf(q) };
    const worker = workerOf(
      HOST,
      handlers(fake.host, { pollMs: 10 }).filter((h) => h.def.queue === HOST),
      connection(socket),
    );
    open.push(worker);
    const services = watchRuntime(fake.host, q, enqueueOf(q).request);
    const server = await Effect.runPromise(hostApp(q, services));
    const res = await server.inject({
      method: 'POST',
      url: '/api/host/manage',
      payload: { by: 'admin@example.com', job: { op: 'agent.set', id: 'idris', cpus: '2' } },
    });
    const ref = res.json<{ queue: string; id: string }>();
    expect(ref.queue).toBe(HOST);
    interface Listed {
      jobs: { id: string; state: string; title: string; failedReason: string | null }[];
    }
    const listed = async () => (await server.inject({ method: 'GET', url: `/api/jobs?queue=${HOST}` })).json<Listed>();
    const failed = await until(listed, (l) => l.jobs.some((j) => j.state === 'failed'));
    expect(failed.jobs[0]).toMatchObject({
      id: ref.id,
      state: 'failed',
      title: 'Resize idris',
      failedReason: 'idris is busy',
    });
    const log = (await server.inject({ method: 'GET', url: `/api/host/jobs/log?id=${ref.id}` })).json<{
      text: string;
    }>();
    expect(log.text).toContain('$ agentctl agent set idris --cpus 2\nerror: idris is busy');
    answer = { code: 0, text: 'resized\n' };
    const retried = await server.inject({ method: 'POST', url: '/api/jobs/retry', payload: ref });
    expect(retried.statusCode).toBe(200);
    const done = await until(listed, (l) => l.jobs.some((j) => j.state === 'completed'));
    expect(done.jobs[0]?.state).toBe('completed');
    expect(fake.host.events.list(['agents']).map((e) => e.title)).toEqual(['Resize idris done', 'Resize idris failed']);
    await server.close();
    await services.dispose();
  });
});
