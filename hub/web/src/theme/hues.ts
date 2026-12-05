import * as stylex from '@stylexjs/stylex';
import { agent } from './tokens.stylex';

// StyleX needs each theme as its own top-level constant.
// Muted, equally light (about oklch 0.6): agents tell apart without competing with the status colours.
const green = stylex.createTheme(agent, { hue: '#3f9b6a' });
const pink = stylex.createTheme(agent, { hue: '#c2577f' });
const violet = stylex.createTheme(agent, { hue: '#8566c7' });
const amber = stylex.createTheme(agent, { hue: '#b37e2a' });
const sky = stylex.createTheme(agent, { hue: '#3f84b8' });
const red = stylex.createTheme(agent, { hue: '#c25548' });
const teal = stylex.createTheme(agent, { hue: '#2f958f' });
const indigo = stylex.createTheme(agent, { hue: '#5d6fc9' });
const named = { green, pink, violet, amber, sky, red, teal, indigo };
const themes = Object.values(named);
let chosen: Record<string, string> = {};
let version = 0;

const pick = (id: string) => {
  let h = 0;
  for (const ch of id) h = (h * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  return themes[h % themes.length];
};

const themeOf = (colors: Record<string, string>, profile: string) => {
  const name = colors[profile];
  return (name && (named as Partial<Record<string, typeof green>>)[name]) || pick(profile);
};

/** Takes the agents' chosen colours (the nav's); returns a number that changes when any agent's colour does, so what
 * was drawn before they came (each in its fallback colour) can be drawn again. */
export const setAgentColors = (colors: Record<string, string> | undefined) => {
  const next = colors ?? {};
  const ids = new Set([...Object.keys(chosen), ...Object.keys(next)]);
  if ([...ids].some((id) => themeOf(chosen, id) !== themeOf(next, id))) version += 1;
  chosen = next;
  return version;
};

let hostAgent = '';

/** Takes the host agent's name (the nav's agent marked `host`; admins only) so every badge of it draws the machine's
 * glyph; must run before setAgentColors, whose number then changes with it. */
export const setHostAgent = (name: string | undefined) => {
  if ((name ?? '') !== hostAgent) version += 1;
  hostAgent = name ?? '';
};

export const isHostAgent = (name: string | null | undefined) => !!name && name === hostAgent;

/** Spread into stylex.props(...) to give an element and its children an agent's colour. */
export const hueTheme = (profile: string | null | undefined) => (profile ? themeOf(chosen, profile) : undefined);
