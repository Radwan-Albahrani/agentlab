import * as stylex from '@stylexjs/stylex';
import { colors as kit } from 'liquid-glass-ui-sdk/tokens.stylex';
import { colors } from './tokens.stylex';

// The liquid-glass-ui kit draws the controls; the hub's tokens are its colours, so one set of names
// (tokens.stylex.ts) themes the screens and the kit alike. Set on <html>: menus, sheets and toasts render in the body.
const kitColors = stylex.createTheme(kit, {
  bg: colors.bg,
  panel: colors.panel,
  raised: colors.raised,
  sunk: colors.sunk,
  hover: colors.hover,
  fg: colors.fg,
  muted: colors.muted,
  faint: colors.faint,
  line: colors.line,
  // the kit draws only its checkbox and radio rings in line2: they are control edges
  line2: colors.control,
  accent: colors.accent,
  accentFill: colors.accent,
  onAccent: colors.accentFg,
  accentSoft: colors.accentSoft,
  ok: colors.ok,
  okSoft: colors.okSoft,
  warn: colors.warn,
  warnSoft: colors.warnSoft,
  bad: colors.bad,
  badSoft: colors.badSoft,
  info: colors.info,
  infoSoft: colors.infoSoft,
  idleSoft: colors.idleSoft,
  focus: colors.accent,
});

export function applyKitTheme() {
  const { className } = stylex.props(kitColors);
  if (className) document.documentElement.classList.add(...className.split(' '));
}
