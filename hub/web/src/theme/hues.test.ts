import { afterEach, describe, expect, it } from 'vitest';
import { hueTheme, setAgentColors } from './hues';

describe('hueTheme', () => {
  afterEach(() => {
    setAgentColors(undefined);
  });

  it('picks the same colour for an id every time, without a chosen one', () => {
    expect(hueTheme('example')).toBe(hueTheme('example'));
    expect(hueTheme(null)).toBeUndefined();
  });

  it('uses the colour chosen in cluster.toml', () => {
    setAgentColors({ alpha: 'green', beta: 'green', gamma: 'red' });
    expect(hueTheme('alpha')).toBe(hueTheme('beta'));
    expect(hueTheme('alpha')).not.toBe(hueTheme('gamma'));
  });

  it('says when a colour changed, so what was drawn in the fallback colour is drawn again', () => {
    const first = setAgentColors({ alpha: 'green', gamma: 'red' });
    expect(setAgentColors({ alpha: 'green', gamma: 'red' })).toBe(first);
    expect(setAgentColors({ alpha: 'green', gamma: 'teal' })).not.toBe(first);
  });

  it('falls back to the picked colour for an unknown name', () => {
    const picked = hueTheme('delta');
    setAgentColors({ delta: 'chartreuse' });
    expect(hueTheme('delta')).toBe(picked);
  });
});
