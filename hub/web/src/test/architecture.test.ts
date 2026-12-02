// What the web app's code may not grow back. Import boundaries are oxlint's (no-restricted-imports in .oxlintrc.json).
const sources = import.meta.glob<string>(['../**/*.{ts,tsx}', '!../**/*.test.{ts,tsx}'], {
  query: '?raw',
  import: 'default',
  eager: true,
});

const files = Object.entries(sources).map(([path, text]) => ({ path: path.replace(/^\.\.\//, ''), text }));

/** Each file (outside `allowed`) where `pattern` matches, with what it matched. */
function offenders(pattern: RegExp, allowed: (path: string) => boolean = () => false): string[] {
  const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  return files.flatMap(({ path, text }) => {
    if (allowed(path)) return [];
    const hits = [...text.matchAll(global)].map((m) => m[0].trim().slice(0, 60));
    return hits.length ? [`${path}: ${hits.join(' | ')}`] : [];
  });
}

const inUi = (path: string) => path.startsWith('ui/');
const inTheme = (path: string) => path.startsWith('theme/');

describe('architecture', () => {
  it('sees the whole app', () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it('reads what the hub derives instead of deriving it again', () => {
    // the hub's screens.outcome (pulls[].outcome) and its case filters (cases[].open, cases[].needsYou)
    expect(offenders(/\b(?:function|const|let)\s+(?:outcomeOf|isOpen|needsYou|copyBusy)\b/)).toEqual([]);
  });

  it('keeps colours in the theme', () => {
    // brand logos keep their brand colours; the tab strip's fade is an alpha mask, not a colour anyone sees
    const exempt = (path: string) => inTheme(path) || path === 'ui/Icon.tsx' || path === 'ui/Tabs.tsx';
    expect(offenders(/['"`\s(]#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch)\(/, exempt)).toEqual([]);
  });

  it('draws motion, gradients and colour mixes only in ui/ and theme/', () => {
    const shared = (path: string) => inUi(path) || inTheme(path);
    expect(offenders(/stylex\.keyframes|repeating-linear-gradient|color-mix\(/, shared)).toEqual([]);
  });

  it('mixes the toned lines and the veil from the colours they name', () => {
    const tokens = files.find(({ path }) => path === 'theme/tokens.stylex.ts')?.text ?? '';
    const hexes = (name: string) =>
      [...(new RegExp(`^\\s*${name}: '([^']*)'`, 'm').exec(tokens)?.[1] ?? '').matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => m[0]);
    const [lightLine, darkLine] = hexes('line');
    expect(hexes('line')).toHaveLength(2);
    for (const tone of ['ok', 'warn', 'bad', 'info', 'accent']) {
      const [light, dark] = hexes(tone);
      expect({ tone, mix: hexes(`${tone}Line`) }).toEqual({ tone, mix: [light, lightLine, dark, darkLine] });
    }
    expect(hexes('veil')).toEqual(hexes('sunk'));
    expect(hexes('sunk')).toHaveLength(2);
  });

  it('has one page heading, from ui/page', () => {
    // the companion's identity card is its page's heading (the page has no PageHead)
    const allowed = (path: string) => path === 'ui/page.tsx' || path === 'screens/companion/index.tsx';
    expect(offenders(/<h1\b/, allowed)).toEqual([]);
  });

  it('declares Tone once: the hub sends it (api/types), ui/status draws it', () => {
    const allowed = (path: string) => path === 'api/types.ts' || path === 'ui/status.tsx';
    expect(offenders(/\btype\s+Tone\s*=/, allowed)).toEqual([]);
  });

  it('lets ui/ read api/ only for its types (ActButton alone runs useAct)', () => {
    const allowed = (path: string) => !inUi(path);
    const valueImports = offenders(/^import\s+(?!type\b)[^;]*from\s+'\.\.\/api\/(?!useAct')[^']+';$/m, allowed);
    expect(valueImports).toEqual([]);
    expect(offenders(/from\s+'\.\.\/api\/useAct'/, (path) => !inUi(path) || path === 'ui/actions.tsx')).toEqual([]);
  });

  it('has one primitive per visual concept, in ui/', () => {
    const outside = (path: string) => inUi(path);
    const shadows =
      /\b(?:function|const)\s+(?:Callout|Notice|LiveLine|LiveEdge|Blink|PulseDot|Kbd|Avatar|Faces|Tiles|Tile|StatGrid|Disclosure|FoldRow)\b/;
    expect(offenders(shadows, outside)).toEqual([]);
    // a hand-built hairline grid: cells on a 1px gap over the line colour, or ringing themselves
    expect(offenders(/gap: 1,\s*(?:padding: 1|backgroundColor: colors\.line)\b|boxShadow: `0 0 0 1px/, outside)).toEqual([]);
    expect(offenders(/<kbd\b/, outside)).toEqual([]);
  });

  it('formats times, dates and sizes in lib/format only', () => {
    const allowed = (path: string) => path === 'lib/format.ts';
    expect(offenders(/\.toLocale(?:Date|Time)?String\(/, allowed)).toEqual([]);
    expect(offenders(/\/\s*1024\b/, allowed)).toEqual([]);
  });

  it('names the chat apps in lib/companion only', () => {
    const allowed = (path: string) => path === 'lib/companion.ts';
    expect(offenders(/'(?:Slack|Telegram|WhatsApp)'|\[\s*'(?:slack|telegram|whatsapp)'\s*,/, allowed)).toEqual([]);
  });

  it('links a WhatsApp phone in one place: LinkWhatsApp, through useWhatsappLink', () => {
    // whoever links their phone is whom the companion acts as: one card asks for the link and shows it
    const card = (path: string) => path === 'screens/companion/LinkWhatsApp.tsx';
    expect(offenders(/\buseWhatsappLink\(/, (path) => card(path) || path === 'api/queries.ts')).toEqual([]);
    expect(offenders(/\/whatsapp-link\b/, card)).toEqual([]);
  });

  it('keeps every agent page inside AgentLayout, so each shows the agent and companion bar', () => {
    const app = files.find(({ path }) => path === 'App.tsx')?.text ?? '';
    const [, inside = ''] = /<Route element=\{<AgentLayout \/>\}>([\s\S]*?)<\/Route>/.exec(app) ?? [];
    const agentRoutes = (text: string) => [...text.matchAll(/<Route\b[^>]*\bpath="\/agents\/[^"]*"/g)].map((m) => m[0]);
    expect(agentRoutes(inside).length).toBeGreaterThan(3);
    expect(agentRoutes(app)).toEqual(agentRoutes(inside));
    expect(offenders(/<Route\b[^>]*\bpath="\/agents\//, (path) => path === 'App.tsx')).toEqual([]);
  });

  it('lets no screen pick a chat app by its id: what an app does differently is CHAT_APPS', () => {
    const screen = (path: string) => path.startsWith('screens/');
    expect(offenders(/'(?:slack|telegram|whatsapp)'/, (path) => !screen(path))).toEqual([]);
  });

  it('uses every ui export somewhere else', () => {
    const exported = files
      .filter(({ path }) => inUi(path))
      .flatMap(({ path, text }) =>
        [...text.matchAll(/^export\s+(?:const|function|type|interface)\s+(\w+)/gm)].map((m) => ({ path, name: m[1] ?? '' })),
      );
    const unused = exported.filter(
      ({ path, name }) => !files.some((f) => f.path !== path && new RegExp(`\\b${name}\\b`).test(f.text)),
    );
    expect(exported.length).toBeGreaterThan(50);
    expect(unused.map(({ path, name }) => `${path}: ${name}`)).toEqual([]);
  });
});
