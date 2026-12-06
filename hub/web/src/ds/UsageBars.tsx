import * as stylex from '@stylexjs/stylex';
import { Meter } from 'liquid-glass-ui-sdk';
import { colors, media, size, space } from 'liquid-glass-ui-sdk/tokens.stylex';

// An account's usage limits as bars under its row in a Group: each window's name, when it resets and how much of it
// is used, the fill turning amber, then red, near the limit. The row above it is `last`, so no hairline splits them.

const styles = stylex.create({
  item: {
    position: 'relative',
    display: 'grid',
    gridTemplateColumns: { default: 'minmax(0, 1fr)', [media.desktop]: 'repeat(2, minmax(0, 1fr))' },
    columnGap: space.xxxl,
    rowGap: space.lg,
    paddingTop: space.xs,
    paddingBottom: space.lg,
    paddingInlineStart: size.inset,
    paddingInlineEnd: space.xl,
    minWidth: 0,
    // the hairline to the next row, starting where the text does, as a row's
    '::after': {
      content: '""',
      position: 'absolute',
      bottom: 0,
      right: 0,
      left: size.inset,
      height: 1,
      backgroundColor: colors.separator,
      transform: 'scaleY(0.5)',
      transformOrigin: '0 100%',
      display: { default: 'block', ':is(li:last-child)': 'none' },
    },
  },
  name: { color: colors.fg, fontWeight: 500 },
});

export interface UsageWindow {
  label: string;
  /** 0-100 */
  used: number;
  /** "resets in 2 h", or '' when unknown */
  resets: string;
}

export function UsageBars({ windows }: { windows: UsageWindow[] }) {
  return (
    <li {...stylex.props(styles.item)}>
      {windows.map((w) => (
        <Meter
          key={w.label}
          value={Math.min(100, Math.max(0, Math.round(w.used)))}
          label={
            <>
              <span {...stylex.props(styles.name)}>{w.label}</span>
              {w.resets && ` · ${w.resets}`}
            </>
          }
        />
      ))}
    </li>
  );
}
