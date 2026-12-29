// A review whose code review is posted and that only waits for a phone test on a linked machine: it says so and gives up
// its slot, at most as many at a time as there are slots; the run that handed its PR over hears where it is.
import { fresh, setSettings, slack } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import { MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { bridgeClient as t3, projects } from '#backend/src/features/chats/index.ts';
import { publish } from '#backend/src/features/companions/index.ts';
import { handing, reviewing as reviews, type ReviewEntry } from '#backend/src/features/reviews/index.ts';
import { onLinkedMachine } from '#backend/src/features/reviews/utils/linked.ts';
import { slotsFull, working } from '#backend/src/features/reviews/utils/slots.ts';
import { reviewOf, state, type Task } from '#backend/src/features/tasks/index.ts';
import { FakeGitHub, REPO } from '#tests/backend/support/companion/fakes/github.ts';
import { askReview, holdReviews, type ReviewQueue } from '#tests/backend/support/companion/helpers-reviews.ts';
import { aSnapshot } from '#tests/backend/support/companion/helpers-tasks.ts';

const AT = Date.parse('2026-11-16T12:00:00Z');
const running = () => ({ ...aSnapshot('completed'), running: true, started: true });
const phone = () => ({
  ...aSnapshot('completed'),
  linked: true,
  waiting: { kind: 'helper' as const, label: 'the phone test', since: AT },
});
let q: ReviewQueue;
let chats: Record<string, ReturnType<typeof aSnapshot>>; // by thread; every other one is running

beforeEach(async () => {
  await fresh();
  setSystemTime(new Date(AT));
  chats = {};
  spyOn(reviews, 'app').mockReturnValue(new FakeGitHub());
  if (slack) spyOn(slack, 'botIn').mockResolvedValue(true);
  const platform = { title: 'app', root: '/workspace/platform', names: new Set([REPO]), vocab: new Set<string>() };
  projects.useProfiles(() => new Map([['p', platform]]));
  for (const k of ['pulls', 'review_batch', 'review_ended', 'review_reruns', 'review_stacks'] as const) delete state[k];
  let n = 0;
  spyOn(t3, 'startThread').mockImplementation(() => Promise.resolve([`T_REV${++n}`, '']));
  spyOn(t3, 'snapshot').mockImplementation((thread) => Promise.resolve(chats[thread] ?? running()));
  q = holdReviews();
});

afterEach(() => {
  setSystemTime();
  mock.restore();
});

function entry(number: number): ReviewEntry {
  const e = state.review_batch?.prs?.find((x) => x.id === `${REPO}#${number}`);
  if (!e) throw new Error(`no entry of ${number}`);
  return e;
}

async function started(number: number): Promise<Task> {
  expect(await askReview(REPO, number)).toBe('');
  await q.poll();
  const t = Object.values(state.tasks).find((x) => reviewOf(x).number === number);
  if (!t) throw new Error('not started');
  return t;
}

// Its code review is on GitHub, ahead of QA.
function codePosted(t: Task): void {
  const r = reviewOf(t);
  r.early = { head: r.head ?? '', url: '', summary: '1 finding', comments: 0, findings: [], threads: {} };
}

// Passes over a minute of nothing but the linked machine.
async function aQuietMinute(): Promise<void> {
  await reviews.tick();
  setSystemTime(new Date(Date.now() + MINUTE_MS + SECOND_MS));
  await reviews.tick();
}

test('it gives up its slot once only the phone test on a linked machine is left, and says so', async () => {
  setSettings({ review_slots: '1' });
  const t = await started(5922);
  codePosted(t);
  chats[t.thread] = phone();
  await reviews.tick();
  expect(entry(5922).state).toBe('reviewing'); // not yet a minute quiet
  expect(slotsFull()).toBe(true);
  await aQuietMinute();
  expect(entry(5922)).toMatchObject({ state: 'waiting', wait: { why: 'linked_machine' }, off_slot: true });
  expect(working()).toEqual([]);
  expect(slotsFull()).toBe(false);
  expect(await handing.signOf(`${REPO}#5922`)).toMatchObject({
    state: 'waiting',
    words: 'Code reviewed, waiting for the phone test',
  });
  state.pulls = [{ id: `${REPO}#5922` } as NonNullable<typeof state.pulls>[number]];
  expect(reviews.rows(publish.card)[0]?.review?.wait?.why).toBe('linked_machine');

  delete chats[t.thread]; // the phone child is done: the lead runs again, and stays off the slots
  await reviews.tick();
  expect(entry(5922)).toMatchObject({ state: 'reviewing', off_slot: true });
  expect(working()).toEqual([]);
  expect((await handing.signOf(`${REPO}#5922`))?.state).toBe('running');
});

test('it keeps its slot while anything here still works for it, and while its code review is not posted', async () => {
  setSettings({ review_slots: '1' });
  const t = await started(5922);
  chats[t.thread] = phone();
  await aQuietMinute();
  expect(entry(5922).off_slot).toBeUndefined(); // nothing posted yet
  codePosted(t);
  chats[t.thread] = { ...phone(), linked: false }; // QA also runs here, in the background
  await aQuietMinute();
  expect(entry(5922)).toMatchObject({ state: 'reviewing' });
  expect(entry(5922).off_slot).toBeUndefined();
  expect(slotsFull()).toBe(true);
});

test('a queued review tells the run that handed it over how many are ahead of it', async () => {
  setSettings({ review_slots: '1' });
  await started(5922);
  for (const n of [5923, 5924]) expect(await askReview(REPO, n)).toBe('');
  expect(await handing.signOf(`${REPO}#5924`)).toMatchObject({ state: 'queued', ahead: 1 });
  expect(await handing.signOf(`${REPO}#1`)).toBeNull();
});

test('at most as many reviews run without a slot as there are slots', async () => {
  setSettings({ review_slots: '2' });
  const [a, b] = [await started(5922), await started(5923)];
  for (const t of [a, b]) codePosted(t);
  setSettings({ review_slots: '1' });
  for (const [n, t] of [
    [5922, a],
    [5923, b],
  ] as const) {
    entry(n).linked_since = AT - 2 * MINUTE_MS;
    expect(onLinkedMachine(entry(n), t, phone())).toBe(true); // it says what it waits for either way
  }
  expect([entry(5922).off_slot, entry(5923).off_slot]).toEqual([true, undefined]);
});
