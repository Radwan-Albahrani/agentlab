// A PR merged on GitHub ends its run as merged from whatever it was at, asking and held included: the ask goes, a
// review still going is ended and nothing more is sent to the work chat.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { decide } from '#backend/src/features/runs/utils/owner-events.ts';
import { companion, handed, toReview } from '#tests/support/accounts/flows.ts';
import { loudLog, quietLog, World } from '#tests/support/accounts/world.ts';

const worlds: World[] = [];
beforeAll(quietLog);
afterAll(loudLog);
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});

async function inReview(bot = true): Promise<World> {
  const w = await World.open();
  w.bot = bot;
  worlds.push(w);
  await toReview(w);
  return w;
}

function merge(w: World): void {
  w.github.pr.state = 'MERGED';
}

// The run is over as after a merge at merge_ok, its chat told nothing more.
async function ends(w: World, within = '1 minute' as '1 minute' | '2 minutes'): Promise<void> {
  const sent = w.t3.sent('t1').length;
  merge(w);
  await w.later(within);
  expect(w.stage()).toBe('merged');
  expect(w.link.last()).toMatchObject({ stage: 'merged', detail: 'merged on GitHub' });
  expect(w.link.last()?.ask).toBeUndefined();
  expect(w.t3.sent('t1')).toHaveLength(sent);
}

function stopped(w: World): void {
  companion(w, 'run1-a1-r0-review', { type: 'withdraw' }, { problem: 'the owner stopped the review' });
}

describe('a PR merged on GitHub', () => {
  test('ends a run in the companion’s review, and withdraws it', async () => {
    const w = await inReview();
    companion(w, 'run1-a1-r0-review', { type: 'take' });
    await ends(w);
    expect(handed(w)).toMatchObject([{ state: 'withdrawn' }]);
  });

  test('ends a run its own chat reviews, and stops that chat', async () => {
    const w = await inReview(false);
    await ends(w);
    expect(w.t3.stops).toEqual(['t2']);
  });

  test('ends a run fixing what the review found', async () => {
    const w = await inReview();
    companion(w, 'run1-a1-r0-review', { type: 'answer' }, { verdict: 'changes', summary: 'a bug' });
    await w.look();
    expect(w.stage()).toBe('fixing');
    await ends(w);
  });

  test('ends a run that asks its owner something', async () => {
    const w = await inReview();
    companion(w, 'run1-a1-r0-review', { type: 'answer' }, { verdict: 'changes', summary: 'a bug' });
    await w.look();
    w.hand('t1', 'card.json', { question: 'Which API?' });
    await w.look();
    expect(w.stage()).toBe('blocked');
    await ends(w, '2 minutes');
    const answer = decide({ runId: 'run1', ask: 'question', yes: true, text: 'the new one', by: 'owner' });
    expect(await w.do('decide', answer).catch(String)).toContain('NotWaiting');
  });

  test('a review withdrawn as it was merged asks nothing and starts no other', async () => {
    const w = await inReview();
    merge(w);
    stopped(w);
    await w.look();
    expect(w.stage()).toBe('merged');
    expect(w.link.got.some((r) => r.ask?.kind === 'stalled')).toBe(false);
    expect(w.t3.chats).toHaveLength(1);
  });

  test('a review the companion refused is not done again', async () => {
    const w = await inReview();
    merge(w);
    companion(w, 'run1-a1-r0-review', { type: 'refuse' }, { problem: 'no GitHub App' });
    await w.look();
    expect(w.stage()).toBe('merged');
    expect(w.t3.chats).toHaveLength(1);
  });

  test('a review chat its owner stopped as it was merged holds nothing', async () => {
    const w = await inReview(false);
    merge(w);
    w.t3.ownerStops('t2');
    await w.later('2 minutes');
    expect(w.stage()).toBe('merged');
    expect(w.link.got.some((r) => r.ask?.kind === 'stalled')).toBe(false);
  });

  test('a run held today with the stopped review clears itself on its next look', async () => {
    const w = await inReview();
    stopped(w);
    await w.look();
    expect(w.link.lastAsk()?.text).toContain('You stopped the review');
    // as the version before saved it: none of the new facts
    w.deps.db.$client.run(`update runs set facts = json_remove(facts, '$.prLookedMs', '$.handedOver', '$.talk')`);
    await ends(w);
  });

  test('a GitHub that does not answer leaves the run as it is', async () => {
    const w = await inReview();
    const answer = w.github.answer.bind(w.github);
    w.github.answer = () => ({ code: 1, out: 'HTTP 502' });
    merge(w);
    await w.later('2 minutes');
    expect(w.stage()).toBe('reviewing');
    expect(handed(w)).toMatchObject([{ state: 'open' }]);
    w.github.answer = answer;
    await ends(w);
  });

  test('is looked for about once a minute', async () => {
    const w = await inReview();
    const before = w.github.calls.length;
    await w.later('3 minutes');
    expect(w.github.calls.length - before).toBeLessThanOrEqual(3);
  });

  test('a PR closed without a merge stays as it is', async () => {
    const w = await inReview();
    w.github.pr.state = 'CLOSED';
    await w.later('2 minutes');
    expect(w.stage()).toBe('reviewing');
  });
});
