// A run whose work ends without a pull request, and the criteria that say when an issue is done: from the plan to Done.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { startFollowed } from '#backend/src/features/runs/utils/followed.ts';
import { decide, startRun, stopRun } from '#backend/src/features/runs/utils/owner-events.ts';
import { dispatch, loudLog, PLAN, PR, quietLog, World } from '#tests/support/accounts/world.ts';

const worlds: World[] = [];
beforeAll(quietLog);
afterAll(loudLog);
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});

const CRITERION = 'The ticket exists and is assigned to Sam';
const NO_PR = { ...PLAN, no_pr: true, done_when: [CRITERION] };
const STEPS = PR.steps;
const DONE = { result: 'Filed ACME-12.', steps: STEPS, done_when: [{ n: 1, met: 'ACME-12, assigned to Sam' }] };

// A run whose plan was taken, at work in its chat t1.
async function working(plan: object = NO_PR): Promise<World> {
  const w = await World.open();
  worlds.push(w);
  await w.do('start', startRun(dispatch()));
  await w.look();
  w.hand('t1', 'card.json', plan);
  await w.look();
  expect(w.stage()).toBe('working');
  return w;
}

async function handOver(w: World, data: object): Promise<void> {
  w.hand('t1', 'card.json', data);
  await w.look();
}

const last = (w: World) => w.t3.sent('t1').at(-1) ?? '';

describe('a run without a pull request', () => {
  test('is asked for a result, and goes to done with each criterion’s proof', async () => {
    const w = await working();
    expect(last(w)).toContain('"result"');
    expect(last(w)).toContain(CRITERION);
    expect(last(w)).not.toContain('git push');

    await handOver(w, DONE);
    expect(w.stage()).toBe('done');
    expect(w.chats().review).toBeFalsy();
    expect(w.github.calls).toEqual([]);
    const report = w.link.last();
    expect(report).toMatchObject({
      stage: 'done',
      noPr: true,
      result: 'Filed ACME-12.',
      doneWhen: [{ text: CRITERION, met: 'ACME-12, assigned to Sam' }],
    });
    expect(report?.said).toContain('Filed ACME-12.');
    expect(report?.said).toContain(`**${CRITERION}**`);
  });

  test('the plan its owner reads says so, with when it is done', async () => {
    const w = await World.open();
    worlds.push(w);
    const d = dispatch();
    await w.do('start', startRun({ ...d, settings: { ...d.settings, plans: 'always' } }));
    await w.look();
    w.hand('t1', 'card.json', NO_PR);
    await w.look();
    const ask = w.link.lastAsk()?.text ?? '';
    expect(ask).toContain('Ends without a pull request.');
    expect(ask).toContain(`Done when:\n\n- ${CRITERION}`);
  });

  test('a plan that says nothing about when it is done is sent back', async () => {
    const w = await World.open();
    worlds.push(w);
    await w.do('start', startRun(dispatch()));
    await w.look();
    w.hand('t1', 'card.json', { ...PLAN, done_when: [] });
    await w.look();
    await w.settle();
    expect(w.stage()).toBe('planning');
    expect(last(w)).toContain('"done_when": 1 to 5');
  });

  test('a result missing a criterion’s proof is sent back naming it', async () => {
    const w = await working();
    await handOver(w, { result: DONE.result, steps: STEPS });
    await w.settle();
    expect(w.stage()).toBe('working');
    expect(last(w)).toContain(`"done_when" 1 is met`);
    expect(last(w)).toContain(CRITERION);
  });

  test.each([
    ['uncommitted files', { head: 'base', dirty: ['app/login.py'] }],
    ['commits of its own', { head: 'c2', dirty: [] }],
  ])('is not taken while its worktree has %s', async (_, tree) => {
    const w = await working();
    w.trees['/wt/t1'] = tree;
    await handOver(w, DONE);
    await w.settle();
    expect(w.stage()).toBe('working');
    expect(last(w)).toContain('a pull request for the changes in your worktree (or drop them)');
  });

  test('is not taken while its worktree can’t be read', async () => {
    const w = await working();
    w.unreadable = true;
    await handOver(w, DONE);
    await w.settle();
    expect(w.stage()).toBe('working');
    expect(last(w)).toContain('a worktree Docket can read');
  });

  test('a run planned for a pull request may end without one when nothing needs to change', async () => {
    const w = await working(PLAN);
    expect(last(w)).toContain('DRAFT pull request');
    expect(last(w)).toContain('nothing needs to change');
    await handOver(w, { ...DONE, result: 'Already fixed.' });
    expect(w.stage()).toBe('done');
  });

  test('a merge with a criterion still open asks the chat for it, and ends once it is proved', async () => {
    const w = await working({ ...PLAN, done_when: [...PLAN.done_when, 'The old rows are backfilled'] });
    await handOver(w, PR);
    w.github.pr = { ...w.github.pr, state: 'MERGED' };
    await w.later('2 minutes');
    expect(w.stage()).toBe('finishing');
    expect(last(w)).toContain('2. The old rows are backfilled');
    expect(last(w)).not.toContain('1. The pull request is merged');
    expect(w.link.last()?.doneWhen?.map((c) => Boolean(c.met))).toEqual([true, false]);

    await handOver(w, { done_when: [] });
    await w.settle();
    expect(w.stage()).toBe('finishing');
    expect(last(w)).toContain('how "done_when" 2 is met');

    await handOver(w, { question: 'Run the backfill on production, please.' });
    expect(w.stage()).toBe('blocked');
    await w.look(); // the merge seen again is no news
    expect(w.stage()).toBe('blocked');
    await w.do('decide', decide({ runId: 'run1', ask: 'question', yes: true, by: 'owner', text: 'Ran it.' }));
    await w.settle();
    expect(w.stage()).toBe('finishing');

    await handOver(w, { done_when: [{ n: 2, met: 'No row is missing' }] });
    expect(w.stage()).toBe('merged');
    expect(w.link.last()?.said).toContain('No row is missing');
  });

  test('a run stopped after its merge goes back to what is left, not to the work', async () => {
    const w = await working({ ...PLAN, done_when: ['The old rows are backfilled'] });
    await handOver(w, PR);
    w.github.pr = { ...w.github.pr, state: 'MERGED' };
    await w.later('2 minutes');
    expect(w.stage()).toBe('finishing');
    await w.do('stop', stopRun('run1', 'owner'));
    await w.later('2 minutes');
    expect(w.stage()).toBe('stopped');

    await w.do('start', startRun(dispatch()));
    await w.later('2 minutes');
    expect(w.stage()).toBe('finishing');
    expect(last(w)).toContain('1. The old rows are backfilled');
  });

  test('a merge with every criterion met ends the run at once', async () => {
    const w = await working(PLAN);
    await handOver(w, PR);
    w.github.pr = { ...w.github.pr, state: 'MERGED' };
    await w.later('2 minutes');
    expect(w.stage()).toBe('merged');
    expect(w.link.last()?.said).toBeUndefined();
  });

  test('a followed run always needs its pull request', async () => {
    const w = await World.open();
    worlds.push(w);
    await w.do(
      'start_followed',
      startFollowed({
        runId: 'run1',
        name: 'app#3',
        title: 'Fix the login loop',
        body: 'The login redirects twice.',
        task: 'The task: stop the login redirecting twice.',
        url: 'https://github.com/acme/app/issues/3',
        settings: { repo: 'app', plans: 'never', merge: 'ask', rounds: 3 },
      }),
    );
    await w.look();
    await handOver(w, NO_PR);
    expect(w.stage()).toBe('working');
    expect(w.facts()?.noPr).toBe(false);
    expect(last(w)).not.toContain('"result"');
    await handOver(w, DONE);
    expect(w.stage()).toBe('working');
  });
});
