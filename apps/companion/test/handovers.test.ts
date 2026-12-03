// The owner's agent hands a Docket card's PR to the companion and gets its verdict back (tests/test_docket_reviews.py).
import { fresh } from './harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { stamp } from '@agentlab/t3db';
import * as handovers from '../src/handovers.ts';
import * as jobs from '../src/jobs.ts';
import * as machine from '../src/machine.ts';
import * as reviews from '../src/reviews.ts';
import type { Task } from '../src/shapes.ts';
import * as t3 from '../src/t3.ts';

type Item = Awaited<ReturnType<typeof t3.handovers>>[number];
type Back = Parameters<typeof t3.handBack>[0];
let asked: [string, number][];
let back: Back[];
let waiting: Item[];

afterEach(() => {
  mock.restore();
});

beforeEach(async () => {
  await fresh();
  asked = [];
  back = [];
  waiting = [];
  spyOn(reviews, 'request').mockImplementation((repo, number) => {
    asked.push([repo, number]);
    return Promise.resolve('');
  });
  spyOn(reviews, 'queued').mockReturnValue(false);
  spyOn(t3, 'handovers').mockImplementation(() => Promise.resolve(waiting));
  spyOn(t3, 'handBack').mockImplementation((b) => {
    back.push(b);
    return Promise.resolve();
  });
});

function reviewTask(start: string, { published = true, blocking = 0, running = false } = {}): Task {
  const review = {
    id: 'acme/app#12',
    summary: 'One bug',
    url: 'https://github.com/acme/app/pull/12#review',
    ...(published && { published: 'abc', counts: { findings: 1, blocking, open: 0, open_blocking: 0, qa: '' } }),
  };
  spyOn(machine, 'running').mockReturnValue(running);
  return { start, review } as unknown as Task;
}

function latestIs(task: Task): void {
  spyOn(reviews, 'latest').mockReturnValue(['k', task]);
}

const item = (id: string, number = 12, kind: Item['kind'] = 'review', repo = 'acme/app'): Item => ({
  id,
  kind,
  repo,
  number,
});

test('a handed pr is reviewed and its verdict handed back', async () => {
  latestIs(reviewTask('2020-01-01T00:00:00.000Z')); // an older one
  waiting = [item('card-1')];
  const took = stamp();
  await handovers.tick();
  expect(asked).toEqual([['acme/app', 12]]);
  expect(back).toEqual([]); // only an older review so far
  expect(jobs.inlineRuns().find((r) => r.name === 'handover')?.id).toBe('handover-card-1');

  const later = stamp();
  const it = { ...item('card-1'), asked: took };
  latestIs(reviewTask(later, { running: true }));
  expect(await handovers.follow(it, took)).toBe(false);
  latestIs(reviewTask(later, { blocking: 1 }));
  expect(await handovers.follow(it, took)).toBe(true);
  expect(back).toEqual([
    {
      id: 'card-1',
      state: 'done',
      verdict: 'changes',
      summary: 'One bug',
      url: 'https://github.com/acme/app/pull/12#review',
    },
  ]);
  await handovers.tick(); // the same hand-over again: its job already ran
  expect(asked).toHaveLength(1);
});

test('a clean published review is handed back as approve', async () => {
  latestIs(reviewTask(stamp()));
  expect(await handovers.follow(item('card-1'), '2020-01-01T00:00:00.000Z')).toBe(true);
  expect(back[0]?.verdict).toBe('approve');
});

test('without a github app or a published review the agent is told to review itself', async () => {
  spyOn(reviews, 'request').mockResolvedValue('the GitHub App is not set up yet');
  waiting = [item('card-1'), item('card-2', 1, 'review', 'not a repo')];
  await handovers.tick();
  expect(back).toEqual([
    { id: 'card-1', state: 'refused', problem: 'the GitHub App is not set up yet' },
    { id: 'card-2', state: 'refused', problem: 'the GitHub App is not set up yet' },
  ]);
  latestIs(reviewTask(stamp(), { published: false }));
  spyOn(machine, 'outcome').mockReturnValue('failed');
  expect(await handovers.follow(item('card-3'), '2020-01-01T00:00:00.000Z')).toBe(true);
  expect(back.at(-1)).toEqual({
    id: 'card-3',
    state: 'refused',
    problem: 'the review ended without publishing (failed)',
  });
});

test('a review already going counts for the hand over', async () => {
  const going = reviewTask('2026-12-01T09:00:00.000Z', { running: true });
  latestIs(going);
  spyOn(reviews, 'request').mockResolvedValue('acme/app#12 is already being reviewed');
  expect(await handovers.take(item('card-1'))).toEqual({ asked: '2026-12-01T09:00:00.000Z' });
});

test('a merge is always refused: merges run as the owner', async () => {
  waiting = [item('card-1', 12, 'merge')];
  await handovers.tick();
  expect(back).toEqual([{ id: 'card-1', state: 'refused', problem: handovers.MERGE_REFUSED }]);
  expect(asked).toEqual([]);
});

test('a hand over id becomes a job id without colons', () => {
  expect(handovers.jobIdOf('docket:card/1')).toBe('handover-docket-card-1');
});
