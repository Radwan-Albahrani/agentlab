// The owner steers a run after its chat handed over: a comment, or a message in the chat, ends the review or the merge
// and takes the run back to work; the change is reviewed again.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { begin, move, stageOf, step, type PipelineEvent } from '#backend/src/features/runs/machine.ts';
import { decide, startRun, steer } from '#backend/src/features/runs/utils/owner-events.ts';
import { companion, handed, toReview } from '#tests/support/accounts/flows.ts';
import { dispatch, loudLog, PLAN, quietLog, World } from '#tests/support/accounts/world.ts';

const worlds: World[] = [];
beforeAll(quietLog);
afterAll(loudLog);
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});

async function world(bot = false): Promise<World> {
  const w = await World.open();
  w.bot = bot;
  worlds.push(w);
  return w;
}

const FIXED = { pr: 'acme/app#12', fixed: true };
const say = (w: World, text = 'Make it smaller.') => w.do('steer', steer('run1', text, 'c1'));
const review = (w: World, n: number) =>
  companion(w, `run1-a1-r${n}-review`, { type: 'answer' }, { verdict: 'approve', summary: 'good' });

describe('a comment after the hand-over', () => {
  test('ends the companion’s review, reaches the work chat once, and the change is reviewed anew', async () => {
    const w = await world(true);
    await toReview(w);
    companion(w, 'run1-a1-r0-review', { type: 'take' });
    expect(await say(w)).toBe(true);
    expect(await say(w)).toBe(true); // the same one again
    await w.look();
    expect(w.stage()).toBe('fixing');
    expect(handed(w)).toMatchObject([{ state: 'withdrawn' }]);
    expect(w.t3.sent('t1').filter((m) => m.includes('Make it smaller.'))).toHaveLength(1);
    expect(w.t3.sent('t1').at(-1)).toContain('card.json');
    w.hand('t1', 'card.json', FIXED);
    await w.look();
    expect(w.stage()).toBe('reviewing');
    expect(handed(w).at(-1)).toMatchObject({ id: 'run1-a1-r1-review', state: 'open' });
  });

  test('stops the agent’s own review chat', async () => {
    const w = await world();
    await toReview(w);
    expect(await say(w)).toBe(true);
    await w.look();
    expect(w.stage()).toBe('fixing');
    expect(w.t3.stops).toEqual(['t2']);
  });

  test('takes a run that waits for the merge back to work, and nothing merges until it is reviewed again', async () => {
    const w = await world(true);
    await toReview(w);
    review(w, 0);
    await w.look();
    expect(w.stage()).toBe('merge_ok');
    expect(await say(w)).toBe(true);
    await w.look();
    expect(w.stage()).toBe('fixing');
    expect(w.link.last()?.ask).toBeUndefined();
    const merge = decide({ runId: 'run1', ask: 'merge', yes: true, by: 'owner' });
    expect(await w.do('decide', merge).then(String, (e: unknown) => String(e))).toContain('NotWaiting');
    w.hand('t1', 'card.json', FIXED);
    await w.look();
    review(w, 1);
    await w.look();
    expect(w.stage()).toBe('merge_ok');
  });

  test('drops a merge that waits for CI', async () => {
    const w = await world(true);
    await toReview(w);
    review(w, 0);
    await w.look();
    w.github.pr.statusCheckRollup = [{ status: 'IN_PROGRESS' }];
    await w.do('decide', decide({ runId: 'run1', ask: 'merge', yes: true, by: 'owner' }));
    await w.look();
    expect(w.stage()).toBe('merging');
    expect(await say(w)).toBe(true);
    w.github.pr.statusCheckRollup = [{ conclusion: 'SUCCESS' }];
    await w.later('2 minutes');
    expect(w.stage()).toBe('fixing');
    expect(w.github.pr.state).not.toBe('MERGED');
  });

  test('answers a run that asked something', async () => {
    const w = await world();
    await w.do('start', startRun(dispatch()));
    await w.look();
    w.hand('t1', 'card.json', PLAN);
    await w.look();
    w.hand('t1', 'card.json', { question: 'Which API?' });
    await w.look();
    expect(w.stage()).toBe('blocked');
    expect(await say(w, 'The new one.')).toBe(true);
    await w.look();
    expect(w.stage()).toBe('working');
    expect(w.t3.sent('t1').at(-1)).toContain('The owner answers: The new one.');
  });
});

describe('a message the owner types in the work chat', () => {
  test.each(['reviewing', 'merge_ok'])(
    'takes a run in %s back to work, and Docket sends nothing itself',
    async (stage) => {
      const w = await world(true);
      await toReview(w);
      if (stage === 'merge_ok') review(w, 0);
      await w.look();
      expect(w.stage()).toBe(stage as 'reviewing');
      const sent = w.t3.sent('t1').length;
      w.t3.ownerWrites('t1', 'use less memory');
      await w.later('1 minute');
      expect(w.stage()).toBe('fixing');
      expect(w.t3.sent('t1').slice(sent)).toEqual(['use less memory']);
      w.hand('t1', 'card.json', FIXED);
      await w.look();
      expect(w.stage()).toBe('reviewing');
    },
  );

  test('a turn of its own (its background work woke it) leaves the review alone', async () => {
    const w = await world(true);
    await toReview(w);
    w.t3.continues('t1');
    await w.later('1 minute');
    expect(w.stage()).toBe('reviewing');
    expect(handed(w)).toMatchObject([{ state: 'open' }]);
  });
});

describe('the run machine', () => {
  const settings = { plans: 'never', merge: 'ask', rounds: 1 } as const;
  const at = (...events: PipelineEvent[]) => events.reduce(move, begin(settings));
  const opened: PipelineEvent[] = [{ type: 'begin' }, { type: 'planned', risky: false }, { type: 'pr_opened' }];
  const steered: PipelineEvent = { type: 'steered', text: 'smaller' };

  test('before the review starts the work is handed over again, its PR still a draft', () => {
    const [next, owed] = step(at(...opened), steered);
    expect(stageOf(next)).toBe('working');
    expect(owed).toEqual([{ effect: 'steer', text: 'smaller' }]);
  });

  test('a merge that went through all the same ends the run as merged', () => {
    const merging = at(
      ...opened,
      { type: 'review_started' },
      { type: 'reviewed', verdict: 'approve' },
      { type: 'merge_answer', yes: true },
    );
    const back = move(merging, steered);
    expect(stageOf(back)).toBe('fixing');
    expect(stageOf(move(back, { type: 'merged' }))).toBe('merged');
  });
});
