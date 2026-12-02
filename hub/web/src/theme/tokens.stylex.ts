import * as stylex from '@stylexjs/stylex';

/**
 * Control room on Liquid Glass: calm surfaces, solid content, glass only where it floats (theme/glass.ts), and colour
 * only for meaning: blue = act (primary, current, needs you), indigo = running / live, green = ok, amber = warning or
 * paused, red = broken.
 * light-dark(light, dark): the document's color-scheme (theme/mode.ts) picks one.
 */
export const colors = stylex.defineVars({
  bg: 'light-dark(#f2f2f0, #0f1012)',
  panel: 'light-dark(#ffffff, #1a1b1e)',
  raised: 'light-dark(#ffffff, #232428)',
  sunk: 'light-dark(#ebebe8, #0a0a0c)',
  hover: 'light-dark(#ecece9, #26272c)',
  fg: 'light-dark(#121316, #f2f3f5)',
  muted: 'light-dark(#4f535a, #a9aeb6)',
  faint: 'light-dark(#62666d, #92979f)',
  line: 'light-dark(#dededa, #2c2e33)',
  line2: 'light-dark(#c9c9c4, #3d4046)',
  // the edge of a field, switch or checkbox: 3:1 against what it sits on
  control: 'light-dark(#808389, #6f747c)',
  accent: 'light-dark(#0060c7, #5aabff)',
  accentFg: 'light-dark(#ffffff, #03213f)',
  accentSoft: 'light-dark(#e3eefc, #102438)',
  info: 'light-dark(#4743c4, #aaa8ff)',
  infoSoft: 'light-dark(#e9e8fb, #1d1c38)',
  ok: 'light-dark(#17733a, #4fd27a)',
  okSoft: 'light-dark(#e0f3e6, #11291a)',
  warn: 'light-dark(#8a5000, #ffb84d)',
  warnSoft: 'light-dark(#fbeed8, #2f2210)',
  bad: 'light-dark(#b8231a, #ff7066)',
  badSoft: 'light-dark(#fbe3e1, #351614)',
  idleSoft: 'light-dark(#ececea, #26272b)',
  // a whole hairline in a tone (a toned panel, badge or tile): the tone mixed into `line`. Vars can't read vars, so
  // these and `veil` repeat the literals above; src/test/architecture.test.ts keeps them in step.
  okLine: 'light-dark(color-mix(in srgb, #17733a 40%, #dededa), color-mix(in srgb, #4fd27a 40%, #2c2e33))',
  warnLine: 'light-dark(color-mix(in srgb, #8a5000 55%, #dededa), color-mix(in srgb, #ffb84d 55%, #2c2e33))',
  badLine: 'light-dark(color-mix(in srgb, #b8231a 55%, #dededa), color-mix(in srgb, #ff7066 55%, #2c2e33))',
  infoLine: 'light-dark(color-mix(in srgb, #4743c4 45%, #dededa), color-mix(in srgb, #aaa8ff 45%, #2c2e33))',
  // the one panel that asks for the person's click
  accentLine: 'light-dark(color-mix(in srgb, #0060c7 55%, #dededa), color-mix(in srgb, #5aabff 55%, #2c2e33))',
  // a backdrop over content that stays readable through it
  veil: 'light-dark(color-mix(in srgb, #ebebe8 88%, transparent), color-mix(in srgb, #0a0a0c 88%, transparent))',
  onFill: '#ffffff', // text on a coloured fill
  paper: '#ffffff', // white in dark mode too, so QR codes scan
  // content sits on hairlines, not shadows; only glass (menus, sheets, toasts) casts one
  shadow: 'none',
  hoverShadow: 'none',
  popShadow:
    '0 16px 40px light-dark(rgba(20,20,18,.18), rgba(0,0,0,.6)), 0 0 0 0.5px light-dark(rgba(20,20,18,.1), rgba(255,255,255,.06))',
  overlay: 'light-dark(rgba(24,24,22,.3), rgba(0,0,0,.55))',
});

// series colours, each at least 3:1 on a panel in its theme
export const chart = stylex.defineVars({
  c1: 'light-dark(#2f6fb0, #8fb3d9)',
  c2: 'light-dark(#22834a, #6fcf97)',
  c3: 'light-dark(#a66300, #f2a93b)',
  c4: 'light-dark(#7357b8, #b39ddb)',
  c5: 'light-dark(#c4392a, #ff6b57)',
  c6: 'light-dark(#1f7f77, #4fb3a9)',
  c7: 'light-dark(#b8467a, #e88fb0)',
  c8: 'light-dark(#6b717a, #8b929c)',
});

/** Set per agent with hueTheme() (theme/hues.ts). */
export const agent = stylex.defineVars({
  hue: '#8b929c',
});

export const space = stylex.defineVars({
  xxxs: '2px',
  xxs: '4px',
  xs: '6px',
  sm: '8px',
  md: '10px',
  lg: '12px',
  xl: '14px',
  xxl: '16px',
  xxxl: '20px',
  huge: '24px',
  giant: '32px',
});

const PHONE = '@media (max-width: 899.98px)';

/** Desktop is dense; a phone reads at iOS sizes. */
export const text = stylex.defineVars({
  xxs: { default: '12px', [PHONE]: '12px' },
  xs: { default: '12px', [PHONE]: '13px' },
  sm: { default: '13px', [PHONE]: '14px' },
  md: { default: '13px', [PHONE]: '15px' },
  base: { default: '14px', [PHONE]: '15px' },
  body: { default: '14px', [PHONE]: '16px' },
  lg: { default: '16px', [PHONE]: '17px' },
  xl: { default: '19px', [PHONE]: '20px' },
  xxl: { default: '24px', [PHONE]: '24px' },
  display: { default: '30px', [PHONE]: '34px' },
  hero: '38px',
});

/** Content is rounded like the glass around it; pills are capsules. */
export const radius = stylex.defineVars({
  xs: '4px',
  sm: '6px',
  md: '8px',
  lg: '10px',
  xl: '14px',
  xxl: '20px',
  pill: '999px',
});

export const motion = stylex.defineConsts({
  settle: 'cubic-bezier(0.2, 0, 0, 1)',
  still: '@media (prefers-reduced-motion: reduce)',
});

// `nav` is the liquid-glass-ui kit's phone: below 900px the sidebar gives way to the phone's bar
export const media = stylex.defineConsts({
  nav: '@media (max-width: 899.98px)',
  wide: '@media (min-width: 900px)',
  narrow: '@media (max-width: 760px)',
  table: '@media (max-width: 720px)',
  phone: '@media (max-width: 640px)',
  tiny: '@media (max-width: 379.98px)',
  coarse: '@media (pointer: coarse)',
});

// the system's own faces (SF Pro on Apple devices): nothing to download
export const font = stylex.defineVars({
  sans: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI Variable Text", "Segoe UI", Inter, Roboto, system-ui, sans-serif',
  display:
    '-apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI Variable Display", "Segoe UI", Inter, Roboto, system-ui, sans-serif',
  mono: 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace',
});
