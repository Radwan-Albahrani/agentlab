import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, type Chosen, type ModelSettings } from '@agentlab/core/models';
import { placeOf } from '../../../../apps/web/src/shared/utils/places';
import { effortOptions, pinned, runLine } from '../../../../apps/web/src/features/models/utils/tiers';

const scale = { option: 'effort', levels: ['low', 'medium', 'high'], default: 'medium' };
const chosen = (over: Partial<Chosen> = {}): Chosen => ({ model: 'm-1', effort: scale, level: null, ...over });

describe('what a tier runs', () => {
  it('says its model and the effort level it runs at', () => {
    expect(runLine(chosen())).toBe('m-1 ·\u00A0medium');
    expect(runLine(chosen({ level: 'low' }))).toBe('m-1 ·\u00A0low');
    expect(runLine(chosen({ effort: null }))).toBe('m-1');
  });

  it('lists a model’s own effort levels after its default', () => {
    const models = [
      { model: 'm-1', effort: scale },
      { model: 'm-2', effort: null },
    ];
    expect(effortOptions(models, 'm-1')).toEqual([
      { value: '', label: 'Default (medium)' },
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
    ]);
    expect(effortOptions(models, 'm-2')).toEqual([{ value: '', label: 'Default' }]);
  });
});

describe('pinning a tier', () => {
  const pin = { model: 'm-2', effort: 'high' };

  it('pins a model and effort for the provider and keeps its other pins', () => {
    const first = pinned(DEFAULT_SETTINGS, 'claude', 'quick', pin);
    const both = pinned(first, 'claude', 'deep', { model: 'm-3', effort: '' });
    expect(both.pins).toEqual({ claude: { quick: pin, deep: { model: 'm-3' } } });
  });

  it('sets a tier back to auto, and drops a provider with no pins left', () => {
    const settings: ModelSettings = { ...DEFAULT_SETTINGS, pins: { claude: { quick: pin }, codex: { deep: pin } } };
    expect(pinned(settings, 'claude', 'quick', null).pins).toEqual({ codex: { deep: pin } });
  });

  it('leaves what each kind of work uses alone', () => {
    const settings = { ...DEFAULT_SETTINGS, enabled: false };
    expect(pinned(settings, 'claude', 'quick', pin)).toMatchObject({ enabled: false, uses: settings.uses });
  });
});

describe('where the Models page sits', () => {
  it('belongs to Agents with the agent it is opened from, not to Companions', () => {
    expect(placeOf('/agents/admin/models')).toBe('agents');
    expect(placeOf('/agents/admin/accounts')).toBe('agents');
    expect(placeOf('/agents/admin/scout')).toBe('companions');
  });
});
