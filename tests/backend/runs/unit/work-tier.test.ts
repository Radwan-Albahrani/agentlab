// A run's work goes to the model its plan's size needs: sized at the plan, switched in the same chat at the go-ahead,
// changed by its owner with the OK, climbing from there and never down mid-work.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { tierFor, type ModelSettings, type Resolved, type Tier } from '@agentlab/core/models';
import { decide, startRun } from '#backend/src/features/runs/utils/owner-events.ts';
import { dispatch, loudLog, PLAN, PR, quietLog, World } from '#tests/support/accounts/world.ts';

const worlds: World[] = [];
beforeAll(quietLog);
afterAll(loudLog);
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});

const chosen = (model: string) => ({ model, effort: null, level: null });
function tiers(instance: string): Resolved {
  return {
    instance,
    driver: instance,
    default: chosen('standard-model'),
    tiers: { quick: chosen('quick-model'), standard: chosen('standard-model'), deep: chosen('deep-model') },
    auto: { quick: true, standard: true, deep: true },
    top: null,
    models: [],
  };
}

async function world(models: Partial<ModelSettings> = {}, instance = 'claudeAgent'): Promise<World> {
  const w = await World.open();
  worlds.push(w);
  w.t3.tiers = tiers(instance);
  w.models = models;
  await w.do('start', startRun(dispatch()));
  await w.look();
  return w;
}

const fixed = (docket: Tier) => ({
  uses: { helpers: 'standard', triage: 'quick', leafy: 'standard', docket, reviews: 'orchestrator' } as const,
});

// The plan handed over with these words about its size, waiting for the owner's OK.
async function planned(w: World, size: Record<string, unknown> = {}): Promise<string> {
  w.hand('t1', 'card.json', { ...PLAN, risk: 'high', ...size });
  await w.look();
  expect(w.stage()).toBe('plan_ok');
  return w.link.lastAsk()?.text ?? '';
}

async function approved(w: World, build?: Tier): Promise<void> {
  await w.do('decide', decide({ runId: 'run1', ask: 'plan', yes: true, by: 'owner', ...(build ? { build } : {}) }));
  await w.look();
  expect(w.stage()).toBe('working');
}

const models = (w: World) => w.t3.configured.map((c) => c.selection['model']);
const asks = async (w: World) => {
  w.hand('t1', 'card.json', { escalate: 'stuck' });
  await w.look();
};

test('a tier by size: quick only for a simple change that tests cover, deep for a hard one', () => {
  expect(tierFor('simple', true)).toBe('quick');
  expect(tierFor('simple', false)).toBe('standard');
  expect(tierFor('normal', true)).toBe('standard');
  expect(tierFor('hard', false)).toBe('deep');
});

describe('work by the plan’s size', () => {
  test('the planning prompt asks for it, and a missing or odd size is normal', async () => {
    const w = await world();
    expect(w.t3.chats[0]?.message).toContain('"complexity": "simple|normal|hard"');
    const text = await planned(w, { complexity: 'enormous', mechanical: 'yes' });
    expect(text).toContain('Normal: built with the standard model.');
    await approved(w);
    expect(models(w)).toEqual([]);
    expect(w.facts()?.size.level).toBe('normal');
    expect(w.facts()?.tier).toBe('standard');
  });

  test('hard work moves the same chat to the deep tier, on Codex too', async () => {
    const w = await world({}, 'codex');
    const text = await planned(w, { complexity: 'hard', complexity_why: 'a lock order' });
    expect(text).toContain('Hard: built with the strongest model (a lock order).');
    expect(models(w)).toEqual([]); // the plan was on the standard tier
    await approved(w);
    expect(models(w)).toEqual(['deep-model']);
    expect(w.t3.configured[0]?.selection['instanceId']).toBe('codex');
    expect(w.t3.chats).toHaveLength(1);
    expect(w.facts()?.tier).toBe('deep');
  });

  test('a mechanical change goes to the quick tier, and climbs one step at a time', async () => {
    const w = await world();
    await planned(w, { complexity: 'simple', mechanical: true });
    await approved(w);
    expect(models(w)).toEqual(['quick-model']);
    await asks(w);
    expect(models(w)).toEqual(['quick-model', 'standard-model']);
    expect(w.t3.sent('t1').at(-1)).toContain('You are on a stronger model now');
    await asks(w);
    expect(models(w)).toEqual(['quick-model', 'standard-model', 'deep-model']);
    expect(w.facts()?.climbs.map((c) => c.to)).toEqual(['standard', 'deep']);

    // a fix round goes on where the work ended
    w.hand('t1', 'card.json', PR);
    await w.look();
    w.hand('t2', 'review.json', { verdict: 'changes', summary: 'one bug', findings: [{ title: 'Off by one' }] });
    await w.look();
    expect(w.stage()).toBe('fixing');
    expect(models(w)).toHaveLength(3);
    expect(w.facts()?.tier).toBe('deep');
  });

  test('a step of another size goes to a helper on its own tier', async () => {
    const w = await world();
    await planned(w, { step_complexity: { '2': 'hard', '3': 'simple', '1': 'normal' } });
    await approved(w);
    const work = w.t3.sent('t1').at(-1) ?? '';
    expect(work).toContain('(step 2: the deep tier; step 3: the quick tier)');
    expect(models(w)).toEqual([]); // the chat itself stays on the run's part's size
  });

  test('the first part’s size is this run’s', async () => {
    const w = await world();
    const parts = [
      { title: 'Check', steps: [1], complexity: 'hard' },
      { title: 'Rest', steps: [2, 3], complexity: 'simple' },
    ];
    await planned(w, { parts });
    await approved(w);
    expect(models(w)).toEqual(['deep-model']);
  });
});

describe('the owner’s say', () => {
  test('a tier picked with the OK wins over the plan’s size', async () => {
    const w = await world();
    await planned(w, { complexity: 'hard' });
    await approved(w, 'quick');
    expect(models(w)).toEqual(['quick-model']);
  });

  test('a fixed tier is kept, whatever the size', async () => {
    const w = await world(fixed('standard'));
    const text = await planned(w, { complexity: 'hard', step_complexity: { '2': 'simple' } });
    expect(text).toContain('Hard: built with the standard model.');
    await approved(w);
    expect(models(w)).toEqual([]);
    expect(w.t3.sent('t1').at(-1)).not.toContain('the quick tier');
  });

  test('with Token efficiency mode off nothing is said or switched', async () => {
    const w = await world({ enabled: false });
    const text = await planned(w, { complexity: 'hard' });
    expect(text).not.toContain('built with');
    await approved(w);
    expect(models(w)).toEqual([]);
    expect(w.facts()?.tier).toBe('');
  });
});
