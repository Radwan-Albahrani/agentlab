// A long plan is kept whole, from the chat's file to Docket's ask, the work, the sub-issues and the review; one over its
// limits is sent back to be shortened; a Docket one release behind gets it cut, saying so.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { Effect, Exit } from 'effect';
import { CallError } from '@agentlab/core';
import { decide, startRun } from '#backend/src/features/runs/utils/owner-events.ts';
import { Link, liveLayer } from '#backend/src/features/runs/utils/services.ts';
import { dispatch, loudLog, PR, quietLog, World } from '#tests/support/accounts/world.ts';

const worlds: World[] = [];
beforeAll(quietLog);
afterAll(loudLog);
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});

const sentence = (words: string, length: number) => `${words} `.repeat(length).slice(0, length - 4) + 'End.';
const STEP = sentence('Move the check before the save', 900);
const LATER = sentence('Then move the old rows over', 900);
const REASON = sentence('The old release keeps serving', 600);

async function planning(): Promise<World> {
  const w = await World.open();
  worlds.push(w);
  const d = dispatch();
  await w.do('start', startRun({ ...d, settings: { ...d.settings, plans: 'always' } }));
  await w.look();
  return w;
}

describe('a long plan', () => {
  test('reaches the ask, the work, the later parts and the review whole', async () => {
    const w = await planning();
    const parts = [
      { title: 'Check', steps: [1] },
      { title: 'Rows', steps: [2] },
    ];
    const done_when = [{ text: 'The pull request is merged', by_merge: true }];
    w.hand('t1', 'card.json', { plan: [STEP, LATER], risk: 'low', reasons: [REASON], touches: [], parts, done_when });
    await w.look();
    const ask = w.link.lastAsk()?.text ?? '';
    for (const words of [STEP, LATER, REASON]) expect(ask).toContain(words);
    expect(w.link.last()?.detail).toContain(LATER);
    expect(ask).toStartWith(`Risk: low\n\nNormal: built with the standard model.\n\n1. ${STEP}\n2. ${LATER}\n\n`);
    expect(ask).toEndWith(`Why:\n\n- ${REASON}`);

    await w.do('decide', decide({ runId: 'run1', ask: 'plan', yes: true, by: 'owner' }));
    await w.settle();
    expect(w.t3.messages.at(-1)?.text).toContain(`1. ${STEP}`);
    expect(w.link.splits[0]?.parts[0]?.body).toContain(`2. ${LATER}`);

    w.hand('t1', 'card.json', { ...PR, steps: [{ step: 1, done: true }] });
    await w.look();
    expect(w.stage()).toBe('reviewing');
    expect(w.t3.chats[1]?.message).toContain(`> 1. ${STEP}`);
  });

  test('over its limits, is sent back to the chat naming what to shorten, and not cut', async () => {
    const w = await planning();
    const long = sentence('Do it all', 2100);
    w.hand('t1', 'card.json', { plan: ['Read it', long], reasons: [sentence('Why', 1100)] });
    await w.look();
    await w.settle();
    expect(w.stage()).toBe('planning');
    expect(w.link.lastAsk()).toBeUndefined();
    expect(w.facts()?.plan).toEqual([]);
    const back = w.t3.messages.at(-1)?.text ?? '';
    expect(back).toContain('did not take the plan');
    expect(back).toContain('- step 2 is 2100 characters: at most 2000');
    expect(back).toContain('- reason 1 is 1100 characters: at most 1000');
  });
});

describe('a Docket one release behind', () => {
  test('is sent a long report again, cut at a word and saying so, so it never stays in the outbox', async () => {
    const w = await planning();
    const got: { detail: string; ask: string }[] = [];
    const report = (input: { detail: string; ask: { text: string } }) => {
      got.push({ detail: input.detail, ask: input.ask.text });
      return input.detail.length > 2000 || input.ask.text.length > 4000
        ? Promise.reject(new CallError(400, 'Too big', 'report'))
        : Promise.resolve({ ok: true });
    };
    const live = liveLayer({ ...w.deps, link: () => ({ report }) as never });
    const long = sentence('A step of the plan', 5000);
    const sent = Link.use((link) =>
      link.report({
        runId: 'run1',
        seq: 9,
        stage: 'plan_ok',
        atMs: 1,
        detail: long,
        ask: { kind: 'plan', text: long },
      }),
    );
    expect(await w.do('report', Effect.exit(sent.pipe(Effect.provide(live))))).toEqual(Exit.void);
    expect(got).toHaveLength(2);
    expect(got[1]?.detail.length).toBeLessThanOrEqual(2000);
    expect(got[1]?.ask.length).toBeLessThanOrEqual(4000);
    expect(got[1]?.ask).toEndWith('Docket is behind this agent. Update it, or read the rest in the run’s chat.)');
  });
});
