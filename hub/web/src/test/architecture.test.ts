// What the web app's code may not grow back. Import boundaries are oxlint's (no-restricted-imports in .oxlintrc.json).
const sources = import.meta.glob<string>(['../**/*.{ts,tsx}', '!../**/*.test.{ts,tsx}'], {
  query: '?raw',
  import: 'default',
  eager: true,
});

describe('architecture', () => {
  it('reads what the hub derives instead of deriving it again', () => {
    // the hub's screens.outcome (pulls[].outcome) and its case filters (cases[].open, cases[].needsYou)
    const derived = /\b(?:function|const|let)\s+(outcomeOf|isOpen|needsYou|copyBusy)\b/;
    const found = Object.entries(sources).flatMap(([path, text]) => {
      const m = derived.exec(text);
      return m ? [`${path}: ${m[1] ?? ''}`] : [];
    });
    expect(Object.keys(sources).length).toBeGreaterThan(50);
    expect(found).toEqual([]);
  });
});
