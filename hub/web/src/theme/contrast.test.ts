// WCAG 2.2 AA over the tokens: text 4.5:1 (1.4.3), control edges and chart marks 3:1 (1.4.11), in both themes.
const tokens = Object.values(
  import.meta.glob<string>('./tokens.stylex.ts', { query: '?raw', import: 'default', eager: true }),
).join('');

/** A token's light and dark hex, from its `light-dark(#light, #dark)`. */
function pair(name: string): [string, string] {
  const value = new RegExp(`^\\s*${name}: '([^']*)'`, 'm').exec(tokens)?.[1] ?? '';
  const hexes = /^light-dark\((#[0-9a-fA-F]{6}), (#[0-9a-fA-F]{6})\)$/.exec(value);
  if (!hexes?.[1] || !hexes[2]) throw new Error(`${name} is not light-dark(#rrggbb, #rrggbb): ${value}`);
  return [hexes[1], hexes[2]];
}

function luminance(hex: string): number {
  const [r = 0, g = 0, b = 0] = [1, 3, 5].map((i) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function ratio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].toSorted((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** Every pair under `min`, as "fg on bg (theme): ratio". */
function failing(fgs: string[], bgs: string[], min: number): string[] {
  return fgs.flatMap((fg) =>
    bgs.flatMap((bg) =>
      (['light', 'dark'] as const).flatMap((theme, i) => {
        const r = ratio(pair(fg)[i] ?? '', pair(bg)[i] ?? '');
        return r < min ? [`${fg} on ${bg} (${theme}): ${r.toFixed(2)}`] : [];
      }),
    ),
  );
}

const SURFACES = ['bg', 'panel', 'raised', 'sunk'];

describe('token contrast', () => {
  it('reads every text colour at 4.5:1 on every surface', () => {
    const inks = ['fg', 'muted', 'faint', 'accent', 'ok', 'warn', 'bad', 'info'];
    expect(failing(inks, SURFACES, 4.5)).toEqual([]);
  });

  it('reads each tone on its own tint, and text on the accent fill', () => {
    const tones = ['accent', 'ok', 'warn', 'bad', 'info'];
    expect(tones.flatMap((tone) => failing([tone], [`${tone}Soft`], 4.5))).toEqual([]);
    expect(failing(['accentFg'], ['accent'], 4.5)).toEqual([]);
  });

  it('draws control edges at 3:1 where they sit', () => {
    expect(failing(['control'], ['panel', 'sunk'], 3)).toEqual([]);
  });

  it('tells chart series from the panel at 3:1', () => {
    const series = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8'];
    expect(failing(series, ['panel'], 3)).toEqual([]);
  });
});
