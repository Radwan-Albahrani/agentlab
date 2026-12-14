// A pull request's author stopping or pausing the companion's reviews of their own pull requests, and re-reviews that
// wait for pushes to settle.
import { bot, ended, fresh, receive, setSettings, slack } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, describe, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FILES } from '#tests/backend/support/companion/env.ts';
import { bridgeClient as t3, projects } from '#backend/src/features/chats/index.ts';
import { routing } from '#backend/src/features/companions/index.ts';
import * as requests from '#backend/src/features/cases/utils/requests.ts';
import { reviewing as reviews, type ReviewEntry } from '#backend/src/features/reviews/index.ts';
import { machine, reviewOf, settled, state, type Json, type Task } from '#backend/src/features/tasks/index.ts';
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import { FakeGitHub, REPO } from '#tests/backend/support/companion/fakes/github.ts';
import { holdReviews, type ReviewQueue } from '#tests/backend/support/companion/helpers-reviews.ts';
import { aSnapshot } from '#tests/backend/support/companion/helpers-tasks.ts';

const REREVIEW_QUIET_MS = reviews.REREVIEW_QUIET_MS;
const AUTHOR = 'U_ALEX'; // the author's chat user, paired with the GitHub login below
const LOGIN = 'sam-example';
const OTHER = 'other-example'; // a PR written by someone this chat user is not
const head = (c: string): string => c.repeat(40);
const A40 = head('a');

let gh: FakeGitHub;
let q: ReviewQueue;
let said: string[]; // what the model was asked
let tiers: string[]; // and on which tier
let answers: string[]; // what it answers, one per call

const route = (m: Parameters<typeof routing.route>[0]) => routing.route(m);
const poll = (): Promise<void> => q.poll();

afterEach(() => {
  mock.restore();
  setSystemTime();
});

beforeEach(async () => {
  await fresh();
  gh = new FakeGitHub();
  spyOn(reviews, 'app').mockReturnValue(gh);
  if (slack) spyOn(slack, 'botIn').mockResolvedValue(true);
  spyOn(requests, 'ownDm').mockResolvedValue(true);
  projects.useProfiles(
    () =>
      new Map([['p', { title: 'app', root: '/workspace/platform', names: new Set([REPO]), vocab: new Set<string>() }]]),
  );
  for (const k of [
    'github_people',
    'github_repos',
    'pulls',
    'review_batch',
    'review_ended',
    'review_reruns',
  ] as const) {
    delete state[k];
  }
  setSettings({ github_people: [{ github: LOGIN, slack: AUTHOR }] });
  said = [];
  tiers = [];
  answers = [];
  spyOn(t3, 'triage').mockImplementation((prompt, model) => {
    said.push(prompt);
    tiers.push(String(model));
    return Promise.resolve({ ok: true, text: answers.shift() ?? '{"action": "none"}', error: '' });
  });
  spyOn(t3, 'startThread').mockImplementation(() => Promise.resolve([`T_REV${said.length}${Math.random()}`, '']));
  q = holdReviews();
});

const pulled = (authors: Record<number, string>, at = A40): void => {
  state.pulls = Object.entries(authors).map(([n, author]) => ({
    id: `${REPO}#${n}`,
    repo: REPO,
    number: Number(n),
    title: `PR ${n}`,
    url: '',
    draft: false,
    author,
    avatar: '',
    labels: [],
    additions: 0,
    deletions: 0,
    created: '',
    updated: '',
    head: at,
    ci: '',
  }));
};

const pushTo = (sha: string): void => {
  for (const p of state.pulls ?? []) p.head = sha;
};

const reviewsOf = (n: number): Task[] => Object.values(state.tasks).filter((t) => reviewOf(t).number === n);
const batch = (): ReviewEntry[] => state.review_batch?.prs ?? [];

async function started(n: number): Promise<Task> {
  expect(await reviews.request(REPO, n)).toBe('');
  await poll();
  const t = reviewsOf(n).at(-1);
  if (!t) throw new Error('not started');
  return t;
}

async function published(task: Task, sha = A40): Promise<void> {
  const box = join(FILES, 'outbox', task.outbox);
  mkdirSync(box, { recursive: true });
  writeFileSync(join(box, 'review.json'), JSON.stringify({ head: sha, findings: [], qa: { verdict: 'skipped' } }));
  reviews.handOver(task, box, { head: sha, findings: [], qa: { verdict: 'skipped' } });
  await settled();
  ended(task, 'answered');
  await poll();
}

const dm = (ts: string, text: string, who = AUTHOR): Json => ({
  channel: 'D_ALEXBOT',
  channel_type: 'im',
  ts,
  user: who,
  text,
});

// What the companion posted in the author's direct chat with it, plain text.
const told = (): string[] => bot.messages.filter((m) => m['channel'] === 'D_ALEXBOT').map((m) => String(m['text']));

function stoppable(): string[] {
  const stopped: string[] = [];
  spyOn(t3, 'snapshot').mockResolvedValue({ ...aSnapshot('completed'), workers: [] });
  spyOn(t3, 'stop').mockImplementation((thread) => {
    stopped.push(thread);
    return Promise.resolve({ ok: true });
  });
  spyOn(t3, 'settles').mockResolvedValue(true);
  return stopped;
}

describe('an author stops their own reviews', () => {
  test('the last two running reviews of their pull requests stop, through the owner Stop path, and they are told which', async () => {
    pulled({ 5922: LOGIN, 5923: LOGIN });
    const one = await started(5922);
    const two = await started(5923);
    const stopped = stoppable();
    answers.push('{"action": "stop", "which": "recent", "count": 2}');
    await receive(route, dm('90.1', 'why do you request so much / cancel the last 2 reviews'), false);
    await poll();
    expect(stopped.toSorted()).toEqual([one.thread, two.thread].toSorted());
    expect([one, two].map((t) => machine.outcome(t))).toEqual(['stopped', 'stopped']);
    const reply = told().at(-1) ?? '';
    expect(reply).toContain('Stopped the reviews of');
    expect(reply).toContain('app#5922');
    expect(reply).toContain('app#5923');
    expect(reviews.isPaused(`${REPO}#5922`)).toBe(false); // a stop is not a pause
    expect(said.at(-1)).toContain('cancel the last 2 reviews'); // the model was asked, the words are not matched
    expect(tiers.at(-1)).toBe('quick');
  });

  test('a queued review leaves its queue', async () => {
    pulled({ 5922: LOGIN });
    expect(await reviews.request(REPO, 5922)).toBe('');
    expect(batch().map((e) => e.state)).toEqual(['queued']);
    answers.push('{"action": "stop", "which": "all"}');
    await receive(route, dm('90.2', 'please stop reviewing my PR'), false);
    expect(batch().map((e) => e.state)).toEqual(['stopped']);
    expect(told().at(-1)).toContain('Stopped the review of');
  });

  test("a request about someone else's pull request is declined and nothing stops", async () => {
    pulled({ 5922: LOGIN, 5930: OTHER });
    await started(5930);
    const stopped = stoppable();
    answers.push('{"action": "stop", "which": "named", "numbers": [5930]}');
    await receive(route, dm('90.3', 'stop the review of #5930'), false);
    await poll();
    expect(stopped).toEqual([]);
    expect(batch().map((e) => e.state)).toEqual(['reviewing']);
    expect(told().at(-1)).toContain('only stop reviews of your own pull requests');
  });

  test('which of several is asked back only when it cannot be told', async () => {
    pulled({ 5922: LOGIN, 5923: LOGIN });
    await started(5922);
    await started(5923);
    const stopped = stoppable();
    answers.push('{"action": "stop", "which": "unclear"}');
    await receive(route, dm('90.4', 'stop that review'), false);
    expect(stopped).toEqual([]);
    expect(told().at(-1)).toContain('Which of your reviews?');
  });

  test('a message that asks nothing about reviews goes on as it would, and a person with no pull request costs no model call', async () => {
    pulled({ 5930: OTHER });
    await receive(route, dm('90.5', 'cancel the last 2 reviews'), false);
    expect(said).toEqual([]);
    pulled({ 5922: LOGIN });
    await receive(route, dm('90.6', `review https://github.com/${REPO}/pull/5922`), false);
    expect(said).toHaveLength(1); // asked, answered "none"
    expect(batch().map((e) => e.id)).toEqual([`${REPO}#5922`]); // and the review it asked for was queued as ever
  });
});

describe('re-reviews wait for pushes to settle', () => {
  async function reviewed(): Promise<void> {
    pulled({ 5922: LOGIN });
    const task = await started(5922);
    await published(task);
    expect(reviewsOf(5922)).toHaveLength(1);
  }

  test('three pushes inside the quiet period make one re-review, once the last has stood still', async () => {
    await reviewed();
    const t0 = Date.now();
    pushTo(head('b'));
    await poll();
    setSystemTime(t0 + 10 * MINUTE_MS);
    pushTo(head('c'));
    await poll();
    setSystemTime(t0 + 20 * MINUTE_MS);
    pushTo(head('d'));
    await poll();
    setSystemTime(t0 + 20 * MINUTE_MS + REREVIEW_QUIET_MS - MINUTE_MS);
    await poll();
    expect(reviewsOf(5922)).toHaveLength(1); // not yet: 29 minutes since the last push
    setSystemTime(t0 + 20 * MINUTE_MS + REREVIEW_QUIET_MS + MINUTE_MS);
    await poll();
    expect(reviewsOf(5922)).toHaveLength(2);
    await poll();
    expect(reviewsOf(5922)).toHaveLength(2); // and only one
  });

  test('a review someone asks for starts at once, on the head as it stands', async () => {
    await reviewed();
    pushTo(head('b'));
    await poll();
    expect(await reviews.request(REPO, 5922)).toBe('');
    await poll();
    expect(reviewsOf(5922)).toHaveLength(2);
    expect(state.review_pushes?.[`${REPO}#5922`]).toBeUndefined(); // no second one follows it
  });

  test('a paused pull request is not reviewed again on a push until its review is asked for', async () => {
    await reviewed();
    answers.push('{"action": "pause", "which": "all"}');
    await receive(route, dm('91.1', 'pause the reviews of my PRs, every push starts one'), false);
    expect(reviews.isPaused(`${REPO}#5922`)).toBe(true);
    expect(told().at(-1)).toContain("I won't review it again when you push");
    const t0 = Date.now();
    pushTo(head('b'));
    await poll();
    setSystemTime(t0 + 2 * REREVIEW_QUIET_MS);
    await poll();
    expect(reviewsOf(5922)).toHaveLength(1);
    expect(await reviews.request(REPO, 5922)).toBe(''); // asked again
    expect(reviews.isPaused(`${REPO}#5922`)).toBe(false);
    await poll();
    expect(reviewsOf(5922)).toHaveLength(2);
  });

  test('a pull request never reviewed is not started by a push', async () => {
    pulled({ 5922: LOGIN });
    pushTo(head('b'));
    await poll();
    setSystemTime(Date.now() + 2 * REREVIEW_QUIET_MS);
    await poll();
    expect(reviewsOf(5922)).toHaveLength(0);
  });
});
