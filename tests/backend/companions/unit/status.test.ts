// "status": which words ask for it, what the owner and a colleague are each told, and that a colleague's answer carries
// nothing of anyone else's.
import { fresh, setSettings } from '#tests/backend/support/companion/harness.ts';
import { beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { statusFor } from '#backend/src/features/companions/utils/status.ts';
import { reviewing as reviews, type ReviewEntry } from '#backend/src/features/reviews/index.ts';
import { machine, newTask, state, type Task } from '#backend/src/features/tasks/index.ts';

const SAM = 'U_SAM';
const LOGIN = 'sam-example';
const MIN = 60_000;
const NOW = new Date(2026, 11, 30, 14, 0).getTime();

beforeEach(async () => {
  await fresh();
  setSystemTime(new Date(NOW));
  for (const k of ['pulls', 'review_batch', 'review_ended', 'review_paused'] as const) delete state[k];
  setSettings({ github_people: [{ github: LOGIN, slack: SAM }], review_slots: '2' });
});

const pulls = (authors: Record<number, string>): void => {
  state.pulls = Object.entries(authors).map(([n, author]) => ({
    id: `acme/api#${n}`,
    repo: 'acme/api',
    number: Number(n),
    title: `Secret title ${n}`,
    url: '',
    draft: false,
    author,
    avatar: '',
    labels: [],
    additions: 0,
    deletions: 0,
    created: '',
    updated: '',
    head: '',
    ci: '',
  }));
};

const entry = (n: number, more: Partial<ReviewEntry>): ReviewEntry => ({
  id: `acme/api#${n}`,
  url: `https://github.com/acme/api/pull/${n}`,
  title: `Secret title ${n}`,
  state: 'requested',
  order: n,
  ...more,
});
const reviewingFor = (n: number, min: number): ReviewEntry =>
  entry(n, { state: 'reviewing', task: `k${n}`, began: NOW - min * MIN });
const endedAgo = (n: number, took: number, ago = 60): ReviewEntry =>
  entry(n, { state: 'approved', began: NOW - (ago + took) * MIN, ended: NOW - ago * MIN });
const batchOf = (...prs: ReviewEntry[]): void => {
  state.review_batch = { channel: 'C1', card: '1.0', prs };
};

function task(channel: string, ts: string, title: string, party: Task['party']): Task {
  const route = { project: 'p', by: 'default' as const, why: '' };
  return newTask(channel, ts, `T_${ts}`, title, '', ts, null, route, party ? { party } : {});
}
const running = (t: Task, by: 'colleague' | 'owner' = 'colleague'): void => {
  machine.retakeTurn(t, by, 'thread', t.party?.user ?? '');
};

describe('the word', () => {
  test.each(['status', 'Status', 'STATUS?', '/status', 'status!!', ' status . '])('%s asks for it', (words) => {
    expect(reviews.statusAsk(words)).toBe(true);
  });
  test.each(["what's the status of the login bug?", 'status of #12', 'statuses', 'status please', ''])(
    '%s does not',
    (words) => {
      expect(reviews.statusAsk(words)).toBe(false);
    },
  );
});

test('nothing going on is one friendly line each', () => {
  expect(statusFor(null).md).toBe('All quiet: nothing is being reviewed, queued, running or waiting for you.');
  expect(statusFor(SAM).md).toBe('Nothing of yours is being reviewed or waiting right now.');
});

test('the owner hears everything, the next three of the queue in the order it runs', () => {
  pulls({ 1: LOGIN });
  batchOf(
    reviewingFor(1, 25),
    entry(2, { order: 9 }),
    entry(3, { order: 3 }),
    entry(4, { order: 4 }),
    entry(5, { order: 5 }),
    entry(6, { order: 2, state: 'waiting', wait: { why: 'stack_layers', since: NOW } }),
    endedAgo(7, 10),
  );
  running(task('D1', '10.0', 'Fix the login bug', { kind: 'owner', user: 'U_OWNER' }), 'owner');
  const { md, plain } = statusFor(null);
  expect(md.split('\n')).toEqual([
    'Reviewing: [api#1](https://github.com/acme/api/pull/1) (25 min)',
    'Next: [api#3](https://github.com/acme/api/pull/3), [api#4](https://github.com/acme/api/pull/4), ' +
      '[api#5](https://github.com/acme/api/pull/5) and 2 more',
    'Finished today: [api#7](https://github.com/acme/api/pull/7) approved',
    'Running: Fix the login bug (1 min)',
    '1 reviewing, 5 waiting',
  ]);
  expect(plain).not.toContain('](');
});

test("a colleague hears of their own only: no one else's titles, tasks or pull requests", () => {
  pulls({ 1: LOGIN, 2: 'other-example', 3: LOGIN, 4: 'other-example', 5: 'other-example' });
  const asked = { channel: 'C1', thread: '2.0', ts: '2.0', user: SAM, name: 'Sam', msg: null, md: '', shown: '' };
  batchOf(
    reviewingFor(1, 25),
    reviewingFor(2, 5),
    entry(3, {}),
    entry(4, {}),
    entry(5, { for: [asked] }),
    endedAgo(9, 10),
  );
  running(task('C1', '20.0', 'Add the export button', { kind: 'colleague', user: SAM }));
  running(task('C1', '21.0', 'Alex private plan', { kind: 'colleague', user: 'U_ALEX' }));
  running(task('D1', '22.0', 'Owner secret errand', { kind: 'errand', user: SAM }), 'owner');
  running(task('C1', '23.0', 'Owner steering this', { kind: 'colleague', user: SAM }), 'owner');
  const { md } = statusFor(SAM);
  expect(md.split('\n')).toEqual([
    'Reviewing: [api#1](https://github.com/acme/api/pull/1) (25 min)',
    'Queued: [api#3](https://github.com/acme/api/pull/3) (1st in line), ' +
      '[api#5](https://github.com/acme/api/pull/5) (3rd in line)',
    'Your tasks: Add the export button (running)',
    '2 reviewing, 3 waiting',
  ]);
  for (const other of ['Secret', 'Alex', 'private', 'Owner secret', 'steering', 'api#2', 'api#4', 'api#9'])
    expect(md).not.toContain(other);
});

test('a task that asked them waits for their answer', () => {
  const t = task('C1', '20.0', 'Add the export button', { kind: 'colleague', user: SAM });
  running(t);
  machine.setAsking(t, true);
  expect(statusFor(SAM).md).toBe('Your tasks: Add the export button (waits for your answer)');
  expect(statusFor(null).md).toBe('Waiting for you: Add the export button');
});

test('the wait is guessed from the recent median and the slots, and only with five to go by', () => {
  pulls({ 3: LOGIN });
  const busy = [reviewingFor(1, 5), reviewingFor(2, 5), entry(3, {})];
  const recent = [20, 30, 60, 90, 100].map((took, i) => endedAgo(10 + i, took, 100));
  batchOf(...busy, ...recent.slice(0, 4));
  expect(statusFor(SAM).md).not.toContain('should start');
  batchOf(...busy, ...recent);
  // first in line, both slots taken: half of the middle one (60 min)
  expect(statusFor(SAM).md).toContain('2 reviewing, 1 waiting · api#3 should start in about 30 min');
  batchOf(entry(3, {}), ...recent); // a free slot: it is about to start
  expect(statusFor(SAM).md).not.toContain('should start');
});

test('paused reviews say so, with no wait guessed', () => {
  pulls({ 3: LOGIN });
  const until = new Date(2026, 11, 30, 15, 0).getTime();
  batchOf(entry(3, { state: 'waiting', wait: { why: 'limit', since: NOW, until } }));
  for (const who of [null, SAM])
    expect(statusFor(who).md).toContain('Reviews are paused for the usage limit until 3:00 PM.');
  batchOf(entry(3, { state: 'waiting', wait: { why: 'sign_in', since: NOW } }));
  expect(statusFor(null).md).toContain('Reviews are paused until the agent is signed in again.');
  delete state.review_batch;
  state.review_paused = ['acme/api#3'];
  expect(statusFor(SAM).md).toContain('You paused reviews of your pull requests');
});
