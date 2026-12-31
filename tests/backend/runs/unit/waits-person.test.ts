// A failing check no code can fix (it waits for a person): the CI fix round says so, the approved run waits without
// asking anything, and GitHub's checks alone move it on.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { lookAt } from '#backend/src/features/runs/utils/look.ts';
import { decide } from '#backend/src/features/runs/utils/owner-events.ts';
import { companion, toReview } from '#tests/support/accounts/flows.ts';
import { dispatch, loudLog, quietLog, World } from '#tests/support/accounts/world.ts';

const worlds: World[] = [];
beforeAll(quietLog);
afterAll(loudLog);
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});

const GATE = { conclusion: 'FAILURE', name: 'approval-gate', workflowName: 'Gate' };
const GREEN = [{ conclusion: 'SUCCESS', name: 'approval-gate', workflowName: 'Gate' }];
const SENTENCE = 'Sam must approve the pull request on GitHub.';
const FIXED = { pr: 'acme/app#12', fixed: true };

function answer(w: World, round: number, findings = 0): void {
  const head = w.github.pr.headRefOid;
  const url = 'https://github.com/acme/app/pull/12#pullrequestreview-7';
  companion(
    w,
    `run1-a1-r${round}-review`,
    { type: 'answer' },
    { verdict: 'approve', summary: 'ok', url, head, findings },
  );
}

// A run approved with nothing open while the gate fails, its CI fix round just begun.
async function fixing(settings = {}, findings = 0): Promise<World> {
  const w = await World.open();
  w.bot = true;
  worlds.push(w);
  w.github.pr.statusCheckRollup = [GATE];
  await toReview(w, dispatch({}, settings));
  answer(w, 0, findings);
  await w.look();
  expect(w.stage()).toBe('fixing');
  return w;
}

async function waiting(settings = {}): Promise<World> {
  const w = await fixing(settings);
  w.hand('t1', 'card.json', { waits: `  ${SENTENCE}  ` });
  await w.look();
  return w;
}

const asks = (w: World, kind: string) => w.link.got.filter((r) => r.ask?.kind === kind);

describe('a check that waits for a person', () => {
  test('the fix round offers the hand-over, and it ends the round: approved, waiting, nothing asked', async () => {
    const w = await fixing();
    expect(w.t3.sent('t1').at(-1)).toContain('as {"waits": "<who must do what, in one sentence>"}');
    w.hand('t1', 'card.json', { waits: SENTENCE });
    await w.look();
    expect(w.stage()).toBe('merge_ok');
    expect(w.link.last()).toMatchObject({
      stage: 'merge_ok',
      detail: `Waiting: ${SENTENCE}`,
      wait: { why: 'person' },
    });
    expect(w.link.last()).not.toHaveProperty('ask');
    expect(asks(w, 'merge')).toEqual([]);
    expect(asks(w, 'question')).toEqual([]);
    const run = w.loaded();
    expect(run && lookAt(run)).toMatchObject({ waiting: true, ask: null, ci: 'failing' });
    await w.later('30 minutes');
    expect(w.stage()).toBe('merge_ok');
  });

  test('open findings are not waited away: the hand-over goes back', async () => {
    const w = await fixing({}, 1);
    expect(w.t3.sent('t1').at(-1)).not.toContain('"waits"');
    w.hand('t1', 'card.json', { waits: SENTENCE });
    await w.look();
    expect(w.stage()).toBe('fixing');
    expect(w.t3.sent('t1').at(-1)).toContain('"fixed": true once the findings are fixed');
  });

  test('a sentence too long is sent back', async () => {
    const w = await fixing();
    w.hand('t1', 'card.json', { waits: 'x'.repeat(301) });
    await w.look();
    expect(w.stage()).toBe('fixing');
    expect(w.t3.sent('t1').at(-1)).toContain('a shorter "waits"');
  });

  test('green checks end the wait: the merge is asked, and merges', async () => {
    const w = await waiting();
    w.github.pr.statusCheckRollup = [{ ...GATE, conclusion: '', status: 'IN_PROGRESS' }];
    await w.later('2 minutes');
    expect(asks(w, 'merge')).toEqual([]);
    w.github.pr.statusCheckRollup = GREEN;
    await w.later('2 minutes');
    expect(w.stage()).toBe('merge_ok');
    expect(w.link.lastAsk()?.text).toContain('with no open findings, CI is green');
    expect(w.link.got.some((r) => r.wait === null)).toBe(true);
    const run = w.loaded();
    expect(run && lookAt(run).waiting).toBe(false);
    await w.do('decide', decide({ runId: 'run1', ask: 'merge', yes: true, by: 'owner' }));
    await w.look();
    expect(w.stage()).toBe('merged');
  });

  test('the low-risk rule is looked at once the checks are green, not while it waits', async () => {
    const w = await waiting({ merge: 'low_risk' });
    await w.later('5 minutes');
    expect([w.stage(), w.facts()?.autoTried]).toEqual(['merge_ok', false]);
    w.github.pr.statusCheckRollup = GREEN;
    await w.later('3 minutes');
    expect(w.facts()?.autoTried).toBe(true);
  });

  test('a check that did not fail before starts a CI fix round, which may wait again', async () => {
    const w = await waiting();
    w.github.pr.statusCheckRollup = [GATE, { conclusion: 'FAILURE', name: 'test', workflowName: 'CI' }];
    await w.later('2 minutes');
    expect(w.stage()).toBe('fixing');
    expect(w.loaded()?.snapshot.context.rounds).toBe(2);
    expect(w.t3.sent('t1').at(-1)).toContain('- test');
    w.hand('t1', 'card.json', { waits: SENTENCE });
    await w.look();
    expect(w.stage()).toBe('merge_ok');
    await w.later('5 minutes');
    expect(w.stage()).toBe('merge_ok');
  });

  test('with the rounds used up, a new failure is the owner’s', async () => {
    const w = await waiting({ rounds: 1 });
    w.github.pr.statusCheckRollup = [GATE, { conclusion: 'FAILURE', name: 'test', workflowName: 'CI' }];
    await w.later('2 minutes');
    expect(w.stage()).toBe('blocked');
    expect(w.link.lastAsk()?.text).toContain('CI is still failing after 1 fix rounds');
  });

  test('merged on GitHub meanwhile ends it', async () => {
    const w = await waiting();
    w.github.pr.state = 'MERGED';
    await w.later('2 minutes');
    expect(w.stage()).toBe('merged');
    expect(asks(w, 'question')).toEqual([]);
  });

  test('a run already asking about it takes an answer as ever', async () => {
    const w = await fixing({ rounds: 1 });
    w.github.pr.headRefOid = 'beef002';
    w.hand('t1', 'card.json', FIXED);
    await w.look();
    answer(w, 1);
    await w.look();
    expect(w.stage()).toBe('blocked');
    await w.do('decide', decide({ runId: 'run1', ask: 'question', yes: true, text: 'Sam approved', by: 'owner' }));
    await w.look();
    expect(w.stage()).toBe('fixing');
    w.hand('t1', 'card.json', FIXED);
    await w.look();
    // nothing changed, so its review is kept and the next fix round starts, which may now say it waits
    expect(w.t3.sent('t1').at(-1)).toContain('"waits"');
    w.hand('t1', 'card.json', { waits: SENTENCE });
    await w.look();
    expect(w.stage()).toBe('merge_ok');
  });
});
