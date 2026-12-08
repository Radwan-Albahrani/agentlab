import * as stylex from '@stylexjs/stylex';
import { colors } from 'liquid-glass-ui-sdk/tokens.stylex';

// The hub's colours: the kit's roles (DESIGN.md), filled with the hub's palette. Every value is light-dark(),
// so the document's color-scheme picks one; contrast is checked in ds/theme.test.ts.
// Dark: true black under grouped panels, as iOS; light: iOS's grouped grey. Increase Contrast darkens text and lines.
const CONTRAST = '@media (prefers-contrast: more)';
const hub = stylex.createTheme(colors, {
  bg: 'light-dark(#f2f2f7, #000000)',
  panel: 'light-dark(#ffffff, #1c1c1e)',
  raised: 'light-dark(#ffffff, #2c2c2e)',
  sunk: 'light-dark(#e5e5ea, #0c0c0d)',
  hover: 'light-dark(rgb(0 0 0 / 0.04), rgb(255 255 255 / 0.06))',
  press: 'light-dark(rgb(0 0 0 / 0.08), rgb(255 255 255 / 0.12))',
  fg: 'light-dark(#0b0b0d, #f5f5f7)',
  muted: { default: 'light-dark(#66666c, #9d9da6)', [CONTRAST]: 'light-dark(#3c3c43, #d1d1d6)' },
  faint: { default: 'light-dark(#6e6e74, #96969f)', [CONTRAST]: 'light-dark(#48484a, #c7c7cc)' },
  line: { default: 'light-dark(#d8d8dc, #38383a)', [CONTRAST]: 'light-dark(#8e8e93, #8e8e93)' },
  line2: { default: 'light-dark(#8a8a8f, #6c6c72)', [CONTRAST]: 'light-dark(#3c3c43, #d1d1d6)' },
  accent: 'light-dark(#0a62cf, #4aa3ff)',
  accentFill: 'light-dark(#0a62cf, #0a6cd6)',
  onAccent: '#ffffff',
  accentSoft: 'light-dark(#e6f0fd, #0d2a48)',
  ok: 'light-dark(#17783a, #3ad15a)',
  okSoft: 'light-dark(#e3f5e8, #0f2e17)',
  warn: 'light-dark(#9a5400, #ffb340)',
  warnSoft: 'light-dark(#fcf0dc, #33240a)',
  bad: 'light-dark(#c8291f, #ff6b63)',
  badSoft: 'light-dark(#fde6e4, #3a1513)',
  badFill: 'light-dark(#d1281f, #d93a30)',
  info: 'light-dark(#4b43c4, #a8a6ff)',
  infoSoft: 'light-dark(#ecebfb, #1f1d3d)',
  idleSoft: 'light-dark(#e9e9ee, #2c2c2e)',
  separator: {
    default: 'light-dark(rgb(60 60 67 / 0.24), rgb(84 84 88 / 0.62))',
    [CONTRAST]: 'light-dark(#8e8e93, #8e8e93)',
  },
  focus: 'light-dark(#0a62cf, #4aa3ff)',
});

/** A chat app keeps its own colour on its tile (its identity); every other tile is neutral. */
export const APP_COLORS: Readonly<Record<string, string>> = {
  slack: '#4a154b',
  whatsapp: '#1f9e55',
  telegram: '#2a9bd8',
  discord: '#5865f2',
};

/** Agents' hues: muted, equally light (about oklch 0.6), so they tell apart without competing with the tones. */
export const AGENT_HUES: Readonly<Record<string, string>> = {
  green: '#3f9b6a',
  pink: '#c2577f',
  violet: '#8566c7',
  amber: '#b37e2a',
  sky: '#3f84b8',
  red: '#c25548',
  teal: '#2f958f',
  indigo: '#5d6fc9',
};

/** Puts the hub's colours on <html>, where sheets, menus and toasts render too. */
export function applyHubTheme() {
  const { className } = stylex.props(hub);
  if (className) document.documentElement.classList.add(...className.split(' '));
}

/** Safari's bars take the page's colour: the grouped background. */
export function paintBars() {
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'))
    meta.content = meta.media.includes('dark') ? '#000000' : '#f2f2f7';
}

/** The sign-in providers' and connectors' marks keep their brand colours. */
export const BRAND_COLORS: Readonly<Record<string, string>> = {
  claude: '#d97757',
  sentry: '#7553ff',
  posthog: '#f9bd2b',
  linear: '#5e6ad2',
};
