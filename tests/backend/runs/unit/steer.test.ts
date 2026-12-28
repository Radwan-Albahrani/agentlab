// The owner talks to a run after its chat handed over, in a comment or in the chat: talking is free. Only a change the
// chat makes ends the review or the merge and takes the run back to work, and nothing merges while it is at it.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { begin, move, stageOf, step, type PipelineEvent } from '#backend/src/features/runs/machine.ts';
import { decide, startRun, steer } from '#backend/src/features/runs/utils/owner-events.ts';
import { approved, companion, handed, toReview } from '#tests/support/accounts/flows.ts';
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

type After = 'reviewing' | 'merge_ok' | 'merging';
const FIXED = { pr: 'acme/app#12', fixed: true };
const say = (w: World, text = 'Make it smaller.', id = 'c1') => w.do('steer', steer('run1', text, id));
const press = (w: World) => w.do('decide', decide({ runId: 'run1', ask: 'merge', yes: true, by: 'owner' }));
function review(w: World, n: number): void {
  companion(w, `run1-a1-r${n}-review`, { type: 'answer' }, { verdict: 'approve', summary: 'good' });
}
function edit(w: World): void {
  w.trees['/wt/t1'] = { head: 'base', dirty: ['app/login.py 1a2b'] };
}

// A run past its hand-over, its companion's review open, approved, or approved and merging once CI is green.
async function at(stage: After): Promise<World> {
  const w = await world(true);
  await toReview(w);
  if (stage !== 'reviewing') {
    review(w, 0);
    await w.look();
  }
  if (stage === 'merging') {
    w.github.pr.statusCheckRollup = [{ status: 'IN_PROGRESS', conclusion: '' }];
    await press(w);
    await w.look();
  }
  expect(w.stage()).toBe(stage);
  return w;
}

async function answers(w: World): Promise<void> {
  w.t3.finish('t1');
  await w.later('10 seconds');
}

describe('a question the owner types in the work chat', () => {
  test.each<After>(['reviewing', 'merge_ok', 'merging'])('leaves a run in %s as it is', async (stage) => {
    const w = await at(stage);
    const sent = w.t3.sent('t1').length;
    const ask = w.link.lastAsk();
    for (const text of ['What is this new endpoint?', 'Do we still version releases?']) {
      w.t3.ownerWrites('t1', text);
      await w.later('1 minute');
      expect(w.stage()).toBe(stage);
      await answers(w);
      expect(w.stage()).toBe(stage);
    }
    expect(w.t3.sent('t1').slice(sent)).toEqual(['What is this new endpoint?', 'Do we still version releases?']);
    expect(handed(w)).toMatchObject([{ state: stage === 'reviewing' ? 'open' : 'done' }]);
    expect(w.link.lastAsk()).toEqual(ask);
  });

  test('leaves the review that goes on valid: its verdict still counts', async () => {
    const w = await at('reviewing');
    w.t3.ownerWrites('t1', 'What is this?');
    await w.later('1 minute');
    review(w, 0);
    await w.look();
    expect(w.stage()).toBe('merge_ok');
    expect(w.link.lastAsk()?.kind).toBe('merge');
  });

  test.each<[string, (w: World) => void]>([
    ['uncommitted changes', edit],
    ['a commit in its worktree', (w) => (w.trees['/wt/t1'] = { head: 'more', dirty: [] })],
  ])('takes it back to work at the first sign of a change: %s', async (_, change) => {
    const w = await at('reviewing');
    const sent = w.t3.sent('t1').length;
    w.t3.ownerWrites('t1', 'use less memory');
    await w.later('1 minute');
    change(w);
    await w.look();
    expect(w.stage()).toBe('fixing');
    expect(handed(w)).toMatchObject([{ state: 'withdrawn' }]);
    expect(w.t3.sent('t1').slice(sent)).toEqual(['use less memory']); // the turn goes on: nothing sent
    await answers(w);
    expect(w.t3.sent('t1').at(-1)).toContain('card.json'); // only now is the card asked for
    w.hand('t1', 'card.json', FIXED);
    await w.look();
    expect(w.stage()).toBe('reviewing');
  });

  test('a commit only the PR shows is read once the turn is over', async () => {
    const w = await at('reviewing');
    w.t3.ownerWrites('t1', 'use less memory');
    await w.later('1 minute');
    w.github.pr.headRefOid = 'beef002';
    await answers(w);
    expect(w.stage()).toBe('fixing');
    expect(handed(w)).toMatchObject([{ state: 'withdrawn' }]);
  });

  test.each<[string, object, string]>([
    ['a new card', FIXED, 'reviewing'],
    ['a question', { question: 'Which API?' }, 'blocked'],
  ])('reads %s the chat wrote', async (_, card, stage) => {
    const w = await at('merge_ok');
    w.t3.ownerWrites('t1', 'use the new API');
    w.hand('t1', 'card.json', card);
    w.t3.finish('t1');
    await w.later('1 minute');
    expect(w.stage()).toBe(stage as 'blocked');
  });

  test('changes left uncommitted at the hand-over are not the owner’s', async () => {
    const w = await world(true);
    w.trees['/wt/t1'] = { head: 'base', dirty: ['notes.txt 9f'] };
    await toReview(w);
    w.t3.ownerWrites('t1', 'What is this?');
    await answers(w);
    expect(w.stage()).toBe('reviewing');
  });

  test.each<After>(['merge_ok', 'merging'])(
    'holds a merge pressed during its turn (%s), then merges',
    async (stage) => {
      const w = await at(stage);
      w.t3.ownerWrites('t1', 'What is this?');
      if (stage === 'merge_ok') await press(w);
      w.github.pr.statusCheckRollup = [{ conclusion: 'SUCCESS' }];
      await w.later('1 minute'); // the CI wait's next look
      expect(w.stage()).toBe('merging');
      expect(w.github.merges).toEqual([]);
      expect(w.link.last()?.detail).toContain('waits until your chat is done');
      await answers(w);
      expect(w.stage()).toBe('merged');
    },
  );

  test('a merge pressed before a change never happens', async () => {
    const w = await at('merge_ok');
    w.t3.ownerWrites('t1', 'use less memory');
    edit(w);
    await press(w);
    await w.later('10 seconds');
    expect(w.stage()).toBe('fixing');
    expect(w.github.merges).toEqual([]);
  });

  test('a merge by itself waits for the turn too', async () => {
    const w = await world(true);
    await toReview(w, dispatch({}, { merge: 'low_risk' }));
    w.t3.ownerWrites('t1', 'What is this?');
    await w.later('10 seconds');
    review(w, 0);
    await w.look();
    expect(w.stage()).toBe('merge_ok');
    await answers(w);
    expect(w.stage()).toBe('merged');
  });

  test('waits for background work of the turn before it says nothing changed', async () => {
    const w = await at('merge_ok');
    w.t3.ownerWrites('t1', 'measure it');
    await w.later('1 minute');
    w.t3.background.add('t1');
    w.t3.finish('t1');
    await press(w);
    await w.later('10 seconds');
    expect(w.github.merges).toEqual([]);
    w.t3.background.delete('t1');
    await w.later('10 seconds');
    expect(w.stage()).toBe('merged');
  });

  test('keeps waiting through a T3 restart in the middle of the turn', async () => {
    const w = await at('merge_ok');
    w.t3.ownerWrites('t1', 'use less memory');
    await w.later('2 minutes');
    w.t3.restart();
    await press(w);
    await w.later('30 seconds');
    expect(w.github.merges).toEqual([]);
    w.t3.continues('t1');
    edit(w);
    await w.later('1 minute');
    expect(w.stage()).toBe('fixing');
  });

  test('a run saved before the hand-over was kept goes on', async () => {
    const w = await at('merge_ok');
    w.deps.db.$client.run(`update runs set facts = json_remove(facts, '$.handedOver', '$.talk')`);
    await w.later('1 minute'); // its first look takes what is there
    w.t3.ownerWrites('t1', 'use less memory');
    edit(w);
    await w.later('2 minutes');
    expect(w.stage()).toBe('fixing');
  });

  test('a turn of its own (its background work woke it) leaves the review alone', async () => {
    const w = await at('reviewing');
    w.t3.continues('t1');
    edit(w);
    await w.later('1 minute');
    expect(w.stage()).toBe('reviewing');
    expect(handed(w)).toMatchObject([{ state: 'open' }]);
  });
});

describe('a question typed while the work goes on', () => {
  async function working(): Promise<World> {
    const w = await world();
    await approved(w);
    await w.look();
    expect(w.stage()).toBe('working');
    return w;
  }
  const reminded = (w: World) => w.t3.sent('t1').filter((m) => m.includes('is waiting for'));

  test.each<['background' | 'helpers']>([['background'], ['helpers']])(
    'brings no reminder while %s of the chat still run',
    async (what) => {
      const w = await working();
      w.t3[what].add('t1');
      w.t3.ownerWrites('t1', 'What is this?');
      await w.later('1 minute');
      w.t3.finish('t1');
      await w.later('2 minutes');
      expect(reminded(w)).toEqual([]);
    },
  );

  test('the reminder stays when the work stopped without a card', async () => {
    const w = await working();
    w.t3.ownerWrites('t1', 'What is this?');
    await answers(w);
    expect(reminded(w)).toHaveLength(1);
  });
});

describe('a comment after the hand-over', () => {
  test('reaches the work chat once, and only a change ends the review', async () => {
    const w = await at('reviewing');
    expect(await say(w)).toBe(true);
    expect(await say(w)).toBe(true); // the same one again
    await w.later('1 minute');
    expect(w.stage()).toBe('reviewing');
    expect(handed(w)).toMatchObject([{ state: 'open' }]);
    const told = w.t3.sent('t1').filter((m) => m.includes('Make it smaller.'));
    expect(told).toHaveLength(1);
    expect(told[0]).toContain('create_comment');
    expect(told[0]).toContain('reply_to "c1"');
    edit(w);
    await w.later('1 minute');
    expect(w.stage()).toBe('fixing');
    expect(handed(w)).toMatchObject([{ state: 'withdrawn' }]);
    w.t3.finish('t1');
    w.hand('t1', 'card.json', FIXED);
    await w.look();
    expect(w.stage()).toBe('reviewing');
    expect(handed(w).at(-1)).toMatchObject({ id: 'run1-a1-r1-review', state: 'open' });
  });

  test.each<After>(['reviewing', 'merge_ok', 'merging'])('that only asks leaves %s as it is', async (stage) => {
    const w = await at(stage);
    const sent = w.t3.sent('t1').length;
    const ask = w.link.lastAsk();
    await say(w, 'What is this?', 'c1');
    await w.look();
    await answers(w);
    await say(w, 'Do we version?', 'c2');
    await w.look();
    await answers(w);
    expect(w.stage()).toBe(stage);
    expect(w.t3.sent('t1').slice(sent)).toHaveLength(2);
    expect(w.link.lastAsk()).toEqual(ask);
    if (stage === 'merge_ok') expect(w.link.last()?.ask?.kind).toBe('merge');
  });

  test('stops the agent’s own review chat once the chat changes something', async () => {
    const w = await world();
    await toReview(w);
    await say(w);
    await w.later('1 minute');
    expect(w.t3.stops).toEqual([]);
    edit(w);
    await w.later('1 minute');
    expect(w.stage()).toBe('fixing');
    expect(w.t3.stops).toEqual(['t2']);
  });

  test('holds a merge until its turn is over', async () => {
    const w = await at('merge_ok');
    await say(w, 'What is this?');
    await press(w);
    await w.later('10 seconds');
    expect(w.github.merges).toEqual([]);
    await answers(w);
    expect(w.stage()).toBe('merged');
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

describe('the run machine', () => {
  const settings = { plans: 'never', merge: 'ask', rounds: 1 } as const;
  const after = (...events: PipelineEvent[]) => events.reduce(move, begin(settings));
  const opened: PipelineEvent[] = [{ type: 'begin' }, { type: 'planned', risky: false }, { type: 'pr_opened' }];
  const told: PipelineEvent = { type: 'told', text: 'smaller', comment: 'c1' };
  const steered: PipelineEvent = { type: 'steered' };
  const merging: PipelineEvent[] = [
    ...opened,
    { type: 'review_started' },
    { type: 'reviewed', verdict: 'approve' },
    { type: 'merge_answer', yes: true },
  ];

  test.each([3, 4, 5, 6])('a comment after %i moves is told to the chat and moves nothing', (count) => {
    const run = after(...merging.slice(0, count));
    const [next, owed] = step(run, told);
    expect(stageOf(next)).toBe(stageOf(run));
    expect(owed).toEqual([{ effect: 'steer', text: 'smaller', comment: 'c1' }]);
  });

  test('a change before the review starts is handed over again, its PR still a draft', () => {
    const [next, owed] = step(after(...opened), steered);
    expect(stageOf(next)).toBe('working');
    expect(owed).toEqual([]);
  });

  test('a merge that went through all the same ends the run as merged', () => {
    const back = move(after(...merging), steered);
    expect(stageOf(back)).toBe('fixing');
    expect(stageOf(move(back, { type: 'merged' }))).toBe('merged');
  });
});
