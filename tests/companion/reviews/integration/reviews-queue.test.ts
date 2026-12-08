// The reviews queue on a real Valkey (AGENTLAB_TEST_QUEUE): a start T3 refuses retries and ends failed with its reason,
// "Reviews at a time" holds across the queue, a batch's job runs after its reviews, and a review run again after its
// worker died continues the chat it opened, a restart or a usage-limit pause never holds or fails its job.
import { bot, ended, fresh, got, setSettings, slack, t3Quiet } from '../../support/harness.ts';
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { connection, stopWorkers } from '@agentlab/platform/queue';
import { Job, type Worker } from 'bullmq';
import * as jobs from '#companion/src/jobs.ts';
import * as machine from '#companion/src/machine.ts';
import * as projects from '#companion/src/projects.ts';
import * as reviews from '#companion/src/reviews.ts';
import type { ReviewEntry, Task } from '#companion/src/shapes.ts';
import { reviewOf, state } from '#companion/src/state.ts';
import * as t3 from '#companion/src/t3.ts';
import { FakeGitHub, REPO } from '../../support/fakes/github.ts';

const SOCKET = process.env['AGENTLAB_TEST_QUEUE'];
const FAST = { attempts: 3, backoff: { type: 'fixed', delay: 50 } }; // the default backoff waits 15 s and more

let workers: Worker[] = [];
let run = 0;
let told: string[];
const saved = { ...reviews.reviewJob.options };

async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}

function reviewing(): Task[] {
  return Object.values(state.tasks).filter((t) => reviewOf(t).id);
}

function entry(number: number): ReviewEntry | undefined {
  return state.review_batch?.prs?.find((e) => e.id === `${REPO}#${number}`);
}

// The review task its job's checkpoint holds, '' before its chat opened.
async function checkpointOf(id: string): Promise<string> {
  return ((await jobs.queue('reviews').getJob(id))?.data as { task?: string } | undefined)?.task ?? '';
}

// The review's chat ended without a verdict: the pass settles it, and its job lets its slot go.
async function endReview(number: number): Promise<void> {
  const t = reviewing().find((x) => reviewOf(x).number === number);
  if (!t) throw new Error(`no review of ${number}`);
  ended(t, 'failed');
  await reviews.tick();
}

describe.skipIf(!SOCKET)('the reviews queue', () => {
  beforeEach(async () => {
    await fresh();
    for (const k of ['pulls', 'review_batch', 'review_reruns', 'review_stacks'] as const) delete state[k];
    t3Quiet();
    if (slack) spyOn(slack, 'botIn').mockResolvedValue(true);
    spyOn(reviews, 'app').mockReturnValue(new FakeGitHub());
    const platform = { title: 'app', root: '/workspace/platform', names: new Set([REPO]), vocab: new Set<string>() };
    projects.useProfiles(() => new Map([['p', platform]]));
    spyOn(t3, 'agentUp').mockResolvedValue(true);
    told = [];
    spyOn(t3, 'startThread').mockImplementation((_p, _t, _m, requestId) => {
      told.push(requestId);
      return Promise.resolve([`T_${requestId}`, '']);
    });
    Object.assign(reviews.reviewJob.options, FAST);
    jobs.useQueues(connection(SOCKET), `-reviews-${process.pid}-${++run}`);
    workers = jobs.startWorkers({ reviews: 8 });
  });

  afterEach(async () => {
    for (const w of workers) await w.close(true); // a review job holds its slot until the review ends
    for (const q of jobs.queues()) await q.obliterate({ force: true });
    await jobs.closeQueues();
    for (const k of Object.keys(reviews.reviewJob.options))
      delete (reviews.reviewJob.options as Record<string, unknown>)[k];
    Object.assign(reviews.reviewJob.options, saved);
    mock.restore();
  });

  test('a start T3 refuses is tried again and ends failed with its reason', async () => {
    spyOn(t3, 'startThread').mockImplementation((_p, _t, _m, requestId) => {
      told.push(requestId);
      return Promise.resolve([null, 'Could not reach T3']);
    });
    expect(await reviews.request(REPO, 5922)).toBe('');
    const id = entry(5922)?.job ?? '';
    await until('the last try', () => told.length === 3);
    await until('the job to fail', async () => (await jobs.queue('reviews').getJobState(id)) === 'failed');
    expect(told).toEqual([id, id, id]); // one request id: a start that got through once is never opened twice
    const job = await jobs.queue('reviews').getJob(id);
    expect(job?.failedReason).toContain('Could not reach T3');
    await until('the batch to end', () => !state.review_batch);
    expect(bot.text()).toContain('Could not reach T3');
    expect(reviewing()).toEqual([]);
  });

  test('reviews at a time holds across the queue', async () => {
    setSettings({ review_slots: '2' });
    await reviews.useSlots();
    for (const n of [5922, 5923, 5924]) expect(await reviews.request(REPO, n)).toBe('');
    await until('two started', () => told.length === 2);
    await Bun.sleep(500);
    expect(told).toHaveLength(2); // the third waits for a slot
    expect(entry(5924)?.state).toBe('queued');
    await endReview(reviewOf(got(reviewing()[0], 'review task')).number ?? 0);
    await until('the third started', () => told.length === 3);
    expect(reviewing()).toHaveLength(3);
  });

  test('a queued review nobody asked for in chat is dropped before it starts, and its slot goes to none', async () => {
    setSettings({ review_slots: '1' });
    await reviews.useSlots();
    for (const n of [5922, 5923]) expect(await reviews.request(REPO, n)).toBe('');
    await until('the first started', () => told.length === 1);
    expect(entry(5923)?.state).toBe('queued');
    expect(await reviews.unqueue(`${REPO}#5923`, 'Withdrawn: the Docket run no longer wants it')).toBe(true);
    expect(entry(5923)?.state).toBe('stopped');
    expect(reviews.queued(`${REPO}#5923`)).toBe(false);
    await endReview(5922);
    await Bun.sleep(500);
    expect(told).toHaveLength(1); // the dropped one never opened a chat
    expect(await reviews.unqueue(`${REPO}#5922`, 'no')).toBe(false); // not queued
  });

  test('a batch ends after its reviews: its job runs once they did', async () => {
    for (const n of [5922, 5923]) expect(await reviews.request(REPO, n)).toBe('');
    await until('both started', () => reviewing().length === 2);
    const card = state.review_batch?.card ?? '';
    const ids = [entry(5922)?.job ?? '', entry(5923)?.job ?? ''];
    const q = jobs.queue('reviews');
    const parent = `batch-${ids[0]}`;
    expect(await q.getJobState(parent)).toBe('waiting-children');
    await endReview(5922);
    await Bun.sleep(300);
    expect(state.review_batch?.card).toBe(card); // one review still going
    await endReview(5923);
    await until('the batch to end', () => !state.review_batch);
    await until('its job to complete', async () => (await q.getJobState(parent)) === 'completed');
    const [a, b, p] = await Promise.all([q.getJob(ids[0] ?? ''), q.getJob(ids[1] ?? ''), q.getJob(parent)]);
    expect(p?.finishedOn ?? 0).toBeGreaterThanOrEqual(Math.max(a?.finishedOn ?? 0, b?.finishedOn ?? 0));
    expect(bot.messages.filter((m) => String(m['text']).startsWith('All 2 reviews done'))).toHaveLength(1);
  });

  test('a review run again after its worker died continues the chat it opened', async () => {
    let lost = false;
    type UpdateData = (this: Job, data: unknown) => Promise<void>;
    const real = Object.getOwnPropertyDescriptor(Job.prototype, 'updateData')?.value as UpdateData;
    spyOn(Job.prototype, 'updateData').mockImplementation(function updateData(this: Job, data: unknown) {
      if (this.name === 'review' && !lost) {
        lost = true;
        return Promise.reject(new TypeError('the connection dropped')); // the chat opened, its checkpoint never written
      }
      return real.call(this, data);
    });
    expect(await reviews.request(REPO, 5922)).toBe('');
    const id = entry(5922)?.job ?? '';
    await until('the second run', () => told.length === 2);
    const checkpoint = async (): Promise<string> =>
      ((await jobs.queue('reviews').getJob(id))?.data as { task?: string } | undefined)?.task ?? '';
    await until('its checkpoint', async () => Boolean(await checkpoint()));
    expect(told).toEqual([id, id]); // the same request: the agent hands back the chat the first run opened
    expect(reviewing()).toHaveLength(1);
    expect(reviewing()[0]?.thread).toBe(`T_${id}`);
    expect(entry(5922)?.state).toBe('reviewing');
  });

  test('a restart mid-review puts its job back in line: no stall, no failure, no second review', async () => {
    expect(await reviews.request(REPO, 5922)).toBe('');
    const id = entry(5922)?.job ?? '';
    const q = jobs.queue('reviews');
    await until('its checkpoint', async () => Boolean(await checkpointOf(id)));
    for (let n = 0; n < 3; n++) {
      await stopWorkers(workers); // a deploy's SIGTERM, three times over
      expect(await q.getJobState(id)).toBe('waiting');
      workers = jobs.startWorkers({ reviews: 8 });
      await until('the job running again', async () => (await q.getJobState(id)) === 'active');
    }
    const client = await q.backend.client;
    expect(await client.hget(q.toKey(id), 'stc')).toBeNull();
    expect(told).toEqual([id]); // one chat, followed by every run
    await endReview(5922);
    await until('the job to complete', async () => (await q.getJobState(id)) === 'completed');
  });

  test('a review paused for the usage limit lets its slot go and goes on with the same chat after the reset', async () => {
    expect(await reviews.request(REPO, 5922)).toBe('');
    const id = entry(5922)?.job ?? '';
    const q = jobs.queue('reviews');
    await until('its checkpoint', async () => Boolean(await checkpointOf(id)));
    const t = reviewing()[0];
    if (!t) throw new Error('no review');
    const now = Date.now() / 1000;
    machine.pause(t, now, now + 3, null); // its job looks again 5 s after the reset
    await reviews.tick();
    expect(entry(5922)?.state).toBe('paused');
    await until('the job delayed', async () => (await q.getJobState(id)) === 'delayed');
    expect(await q.getActiveCount()).toBe(0);
    machine.unpause(t); // T3 resumed the chat at the reset
    await reviews.tick();
    await until('the job running again', async () => (await q.getJobState(id)) === 'active');
    expect(told).toEqual([id]);
    expect((await q.getJob(id))?.attemptsMade).toBe(0); // the wait used no try
    await endReview(5922);
    await until('the job to complete', async () => (await q.getJobState(id)) === 'completed');
  });

  test('a review job restarts failed is recovered only while its chat is still known', async () => {
    expect(await reviews.request(REPO, 5922)).toBe('');
    const id = entry(5922)?.job ?? '';
    const q = jobs.queue('reviews');
    await until('its checkpoint', async () => Boolean(await checkpointOf(id)));
    const job = await q.getJob(id);
    if (!job) throw new Error('no job');
    expect(reviews.resumable(job)).toBe(true);
    job.data = { ...(job.data as object), task: 'gone' }; // a chat this companion no longer knows
    expect(reviews.resumable(job)).toBe(false);
  });
});
