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
const inDs = (path: string) => path.startsWith('next/ds/');
// the new hub's screens and shell compose next/ds only (next/DESIGN.md); the gallery shows every primary on purpose
const composed = (path: string) => path.startsWith('next/screens/') || path.startsWith('next/shell/');
const notComposed = (path: string) => !composed(path);

describe('architecture', () => {
  it('sees the whole app', () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it('reads what the hub derives instead of deriving it again', () => {
    // the hub's screens.outcome (pulls[].outcome) and its case filters (cases[].open, cases[].needsYou)
    expect(offenders(/\b(?:function|const|let)\s+(?:outcomeOf|isOpen|needsYou|copyBusy)\b/)).toEqual([]);
  });

  it('keeps colours in the theme', () => {
    // brand logos keep their brand colours; the tab strip's fade is an alpha mask, not a colour anyone sees; the new
    // hub's palette is next/ds/theme.ts, and its boot paints the phone's status bar before any style loads
    const exempt = (path: string) =>
      inTheme(path) ||
      path === 'ui/Icon.tsx' ||
      path === 'ui/Tabs.tsx' ||
      path === 'next/ds/theme.ts' ||
      path === 'next/boot.tsx';
    expect(offenders(/['"`\s(]#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch)\(/, exempt)).toEqual([]);
  });

  it('draws motion, gradients and colour mixes only in ui/ and theme/ (the new hub: in next/ds)', () => {
    const shared = (path: string) => inUi(path) || inTheme(path) || inDs(path);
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

  it('has one primitive per visual concept, in ui/ (the new hub: in next/ds)', () => {
    const outside = (path: string) => inUi(path) || inDs(path);
    const shadows =
      /\b(?:function|const)\s+(?:Callout|Notice|LiveLine|LiveEdge|Blink|PulseDot|Kbd|Avatar|Faces|Tiles|Tile|StatGrid|Disclosure|FoldRow)\b/;
    expect(offenders(shadows, outside)).toEqual([]);
    // a hand-built hairline grid: cells on a 1px gap over the line colour, or ringing themselves
    expect(offenders(/gap: 1,\s*(?:padding: 1|backgroundColor: colors\.line)\b|boxShadow: `0 0 0 1px/, outside)).toEqual([]);
    expect(offenders(/<kbd\b/, outside)).toEqual([]);
  });

  it('asks for idle time only where Safari, which has none, gets a fallback', () => {
    const unguarded = files.filter(
      ({ text }) => text.includes('requestIdleCallback(') && !text.includes('typeof requestIdleCallback'),
    );
    expect(unguarded.map(({ path }) => path)).toEqual([]);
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

  describe('the new hub’s design system (hub/web/DESIGN.md)', () => {
    it('sees the new hub', () => {
      expect(files.filter(({ path }) => composed(path)).length).toBeGreaterThan(10);
    });

    it('styles nothing in a screen: no inline styles, px, font sizes or families', () => {
      // a page's entry animation moves it in px (WAAPI keyframes, not a style)
      const entry = (path: string) => notComposed(path) || path === 'next/shell/Shell.tsx';
      expect(offenders(/\bstyle=\{|\bclassName=|\bfont(?:Size|Family|Weight)\b/, notComposed)).toEqual([]);
      expect(offenders(/\b\d+(?:\.\d+)?px\b/, entry)).toEqual([]);
    });

    it('puts a control at the end of its row, never stacked under a label', () => {
      // a switch is a SwitchRow; a field or menu is a Row's trailing; a bare <label> or <Switch> is a one-off form
      expect(offenders(/<label\b|<Switch\b(?!Row)/, notComposed)).toEqual([]);
      expect(
        offenders(
          /<\/(?:Text|SectionHeader|Footnote)>\s*<(?:TextField|SegmentedControl|ChipMenu|ToggleChip|Select)\b/,
          notComposed,
        ),
      ).toEqual([]);
    });

    it('has at most one primary button on a screen', () => {
      const screens = files.filter(({ path }) => composed(path) && path !== 'next/screens/Design.tsx');
      const many = screens.filter(({ text }) => (text.match(/variant="filled"/g) ?? []).length > 1).map(({ path }) => path);
      expect(many).toEqual([]);
    });

    it('sets mono only on identifiers', () => {
      const mono = files
        .filter(({ path }) => path.startsWith('next/'))
        .flatMap(({ path, text }) => [...text.matchAll(/<Mono>([\s\S]*?)<\/Mono>/g)].map((m) => ({ path, inside: m[1] ?? '' })));
      const words = mono.filter(({ inside }) => !/^\{[\w.]*\b(?:identifier|id|ref|sha|key)\}$|^[A-Z]+-\d+$/.test(inside.trim()));
      expect(words.map(({ path, inside }) => `${path}: ${inside}`)).toEqual([]);
      expect(offenders(/font\.mono\b/, (path) => path === 'next/ds/layout.tsx' || !path.startsWith('next/'))).toEqual([]);
    });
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
