// The model tiers: chosen by position among the models T3 reports, never by name. The fixtures are several providers;
// a new model in the manifest moves the tiers with no code change.
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_SETTINGS, ModelSettings, levelOf } from '@agentlab/core/models';
import { modelArgs, modelId } from '../../../../packages/t3/src/models.ts';
import { chooseTiers, factsOf, resetTiers, scaleOf, type InstanceFacts } from '../../../../packages/t3/src/tiers.ts';
import { CLAUDE, CODEX, GEMINI, listing, manifestFile, option, tiersOf } from '../../../support/t3-models.ts';

const root = mkdtempSync(join(tmpdir(), 't3-tiers-'));
let n = 0;

afterEach(resetTiers);
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const modelsOf = (f: InstanceFacts) => {
  const r = tiersOf(f);
  return [r.tiers.quick.model, r.tiers.standard.model, r.tiers.deep.model];
};

describe('the tiers are positions among the current models', () => {
  test('Claude: the strongest is deep, T3’s text model is quick, the one between is standard', () => {
    expect(modelsOf(CLAUDE)).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2']);
  });

  test('Codex: no text model, so the weakest is quick; standard is the middle of the rest', () => {
    expect(modelsOf(CODEX)).toEqual(['gpt-daybreak-red-latest', 'gpt-6-luna', 'gpt-6-astra']);
  });

  test('a provider’s fast variants are quick at most, never standard', () => {
    expect(modelsOf(GEMINI)).toEqual(['gemini-3.8-flash-low', 'gemini-4-argon', 'gemini-4-carbon']);
  });

  test('one model is every tier; none is nothing', () => {
    const only = { id: 'claude-opus-5-5', options: [] };
    expect(modelsOf({ ...CLAUDE, models: [only], order: [only.id], textGeneration: '' })).toEqual([
      only.id,
      only.id,
      only.id,
    ]);
    expect(chooseTiers({ ...CLAUDE, models: [], order: [] })).toBeUndefined();
  });

  test('a model T3 offers that the manifest does not list ranks last, as the weakest', () => {
    const extra = { id: 'claude-new-experimental', options: [] };
    expect(modelsOf({ ...CLAUDE, models: [...CLAUDE.models, extra], textGeneration: '' })).toEqual([
      'claude-new-experimental',
      'claude-sonnet-5-5',
      'claude-fable-5-2',
    ]);
  });

  test('a new model in the manifest shifts the tiers with no code change', () => {
    const next = { id: 'claude-sonnet-5-6', options: CLAUDE.models[1]?.options ?? [] };
    const order = ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-haiku-5-5'];
    const after = { ...CLAUDE, models: [...CLAUDE.models, next], order };
    expect(modelsOf(CLAUDE)[1]).toBe('claude-sonnet-5-5');
    expect(modelsOf(after)[1]).toBe('claude-sonnet-5-6'); // standard moved up with the middle
    const stronger = {
      ...after,
      order: ['claude-opus-6', ...order],
      models: [...after.models, { id: 'claude-opus-6', options: [] }],
    };
    expect(modelsOf(stronger)[2]).toBe('claude-opus-6'); // deep followed the strongest
  });

  test('the owner’s pins hold a tier; unpinned tiers stay derived and say auto', () => {
    const pinned = chooseTiers({
      ...CLAUDE,
      pins: { quick: { model: 'claude-sonnet-5-5', effort: 'low' } },
    });
    expect(pinned?.tiers.quick).toMatchObject({ model: 'claude-sonnet-5-5', level: 'low' });
    expect(pinned?.auto).toEqual({ quick: false, standard: true, deep: true });
    expect(pinned?.tiers.standard.model).toBe('claude-sonnet-5-5');
  });

  test('with Token efficiency mode off every tier is T3’s default model', () => {
    const off = tiersOf({ ...CLAUDE, enabled: false, pins: { quick: { model: 'claude-haiku-5-5' } } });
    expect(Object.values(off.tiers).map((t) => t.model)).toEqual([
      'claude-opus-5-5',
      'claude-opus-5-5',
      'claude-opus-5-5',
    ]);
    expect(off.auto).toEqual({ quick: true, standard: true, deep: true });
  });

  test('every model offered is listed, strongest first, with its effort levels', () => {
    expect(tiersOf(CLAUDE).models.map((m) => m.model)).toEqual(CLAUDE.order);
  });
});

describe('effort levels come from the model’s own list', () => {
  test('the levels exclude prompt words; the default is the model’s own', () => {
    const scale = tiersOf(CLAUDE).tiers.standard.effort;
    expect(scale).toEqual({ option: 'effort', levels: ['low', 'medium', 'high', 'xhigh', 'max'], default: 'high' });
  });

  test('a relative effort resolves against each model’s own list', () => {
    const t = tiersOf(CODEX).tiers.deep;
    expect(['lowest', 'default', 'highest'].map((e) => levelOf(t, e as 'lowest'))).toEqual(['low', 'medium', 'xhigh']);
    const claude = tiersOf(CLAUDE).tiers.standard;
    expect(['lowest', 'default', 'highest'].map((e) => levelOf(claude, e as 'lowest'))).toEqual(['low', 'high', 'max']);
  });

  test('a new level a model gains is a level, with no code change', () => {
    const more = {
      ...CODEX.models[0],
      options: [option('reasoningEffort', ['minimal', 'low', 'medium', 'high', 'xhigh', 'turbo'], 'low')],
    };
    const scale = scaleOf(more as never);
    expect(scale?.levels.at(0)).toBe('minimal');
    expect(scale?.levels.at(-1)).toBe('turbo');
  });

  test('a model without an effort option has no scale, and an effort asked of it is left out', () => {
    const t = tiersOf(GEMINI).tiers.deep;
    expect(t.effort).toBeNull();
    expect(levelOf(t, 'highest')).toBeUndefined();
  });

  test('a pinned level is the tier’s default; lowest and highest stay the model’s', () => {
    const t = tiersOf({ ...CLAUDE, pins: { standard: { model: 'claude-sonnet-5-5', effort: 'medium' } } }).tiers
      .standard;
    expect(levelOf(t, undefined)).toBe('medium');
    expect(levelOf(t, 'default')).toBe('medium');
    expect(levelOf(t, 'lowest')).toBe('low');
  });
});

describe('what T3 reports, put together', () => {
  function userdata(settings: unknown, manifest?: unknown): string {
    const dir = join(root, String((n += 1)), 'userdata');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings));
    if (manifest) writeFileSync(join(dir, 'model-manifest.json'), JSON.stringify(manifest));
    return dir;
  }

  test('the default’s instance, its manifest order, its text model and the live options', () => {
    const dir = userdata(
      {
        defaultModelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5' },
        textGenerationModelSelection: { instanceId: 'claudeAgent', model: 'claude-haiku-5-5' },
        providerInstances: { claudeAgent: { driver: 'claudeAgent' } },
      },
      manifestFile(CLAUDE, CODEX),
    );
    const facts = factsOf(dir, listing(CLAUDE, CODEX), DEFAULT_SETTINGS);
    expect(facts && modelsOf(facts)).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2']);
  });

  test('a Codex default gets Codex’s tiers from the same rule', () => {
    const dir = userdata(
      { defaultModelSelection: { instanceId: 'codex', model: 'gpt-6-astra' } },
      manifestFile(CLAUDE, CODEX),
    );
    const facts = factsOf(dir, listing(CLAUDE, CODEX), DEFAULT_SETTINGS);
    expect(facts?.instance).toBe('codex');
    expect(facts && modelsOf(facts)).toEqual(['gpt-daybreak-red-latest', 'gpt-6-luna', 'gpt-6-astra']);
    expect(facts && tiersOf(facts).tiers.standard.effort?.option).toBe('reasoningEffort');
  });

  test('T3 not answering: the manifest’s models and profiles stand in, and a profile hides its prompt words', () => {
    const dir = userdata({ defaultModelSelection: { instanceId: 'claudeAgent' } }, manifestFile(CLAUDE));
    const facts = factsOf(dir, undefined, DEFAULT_SETTINGS);
    const resolved = facts && tiersOf(facts);
    expect(resolved?.tiers.standard.model).toBe('claude-sonnet-5-5');
    expect(resolved?.tiers.standard.effort?.levels).not.toContain('ultrathink');
  });

  test('a model that reaches the manifest and the live list moves the tiers when both are read again', () => {
    const settings = { defaultModelSelection: { instanceId: 'codex' } };
    const before = factsOf(userdata(settings, manifestFile(CODEX)), listing(CODEX), DEFAULT_SETTINGS);
    const grown: InstanceFacts = {
      ...CODEX,
      order: ['gpt-7', ...CODEX.order],
      models: [{ id: 'gpt-7', options: CODEX.models[0]?.options ?? [] }, ...CODEX.models],
    };
    const after = factsOf(userdata(settings, manifestFile(grown)), listing(grown), DEFAULT_SETTINGS);
    expect(before && modelsOf(before)).toEqual(['gpt-daybreak-red-latest', 'gpt-6-luna', 'gpt-6-astra']);
    expect(after && modelsOf(after)).toEqual(['gpt-daybreak-red-latest', 'gpt-6-luna', 'gpt-7']);
  });
});

describe('`t3 thread start` flags', () => {
  const claude = tiersOf(CLAUDE);
  const codex = tiersOf(CODEX);

  test('a tier names its provider, model and the effort asked for', () => {
    expect(modelArgs(claude, { kind: 'tier', tier: 'standard', effort: 'lowest' })).toEqual([
      '--provider',
      'claudeAgent',
      '--model',
      'claude-sonnet-5-5',
      '--option',
      'effort=low',
    ]);
    expect(modelArgs(codex, { kind: 'tier', tier: 'quick', effort: 'highest' })).toEqual([
      '--provider',
      'codex',
      '--model',
      'gpt-daybreak-red-latest',
      '--option',
      'reasoningEffort=xhigh',
    ]);
  });

  test('a tier asked for no effort leaves it to the model’s own default', () => {
    expect(modelArgs(claude, { kind: 'tier', tier: 'deep' })).toEqual([
      '--provider',
      'claudeAgent',
      '--model',
      'claude-fable-5-2',
    ]);
  });

  test('the default model is named only when an effort is asked for; none reported is T3’s own', () => {
    expect(modelArgs(claude, { kind: 'default' })).toEqual([]);
    expect(modelArgs(claude, { kind: 'default', effort: 'highest' })).toEqual([
      '--provider',
      'claudeAgent',
      '--model',
      'claude-opus-5-5',
      '--option',
      'effort=max',
    ]);
    expect(modelArgs(undefined, { kind: 'tier', tier: 'standard' })).toEqual([]);
  });

  test('the model id a chat runs on', () => {
    expect(modelId(codex, { kind: 'tier', tier: 'standard' })).toBe('gpt-6-luna');
    expect(modelId(undefined, { kind: 'default' })).toBe('');
  });
});

test('the settings default to Token efficiency mode on, helpers standard, triage quick, reviews laddered', () => {
  expect(ModelSettings.parse({})).toEqual({
    enabled: true,
    uses: { helpers: 'standard', triage: 'quick', leafy: 'standard', docket: 'standard', reviews: 'ladder' },
    pins: {},
  });
});
