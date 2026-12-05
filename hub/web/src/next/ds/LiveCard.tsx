import * as stylex from '@stylexjs/stylex';
import { Icon } from 'liquid-glass-ui-sdk';
import { colors, duration, font, media, radius, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import type { ReactNode } from 'react';
import { Link } from 'react-router';

// One live process, as a Live Activity: what runs, the step it is on (its line changes in place as it streams), how
// far along, and for how long. The other card a screen may have (DESIGN.md).

const rise = stylex.keyframes({ from: { opacity: 0, transform: 'translateY(6px)' }, to: { opacity: 1, transform: 'none' } });
const sweep = stylex.keyframes({ from: { transform: 'translateX(-100%)' }, to: { transform: 'translateX(100%)' } });

const styles = stylex.create({
  card: {
    display: 'grid',
    gridTemplateColumns: 'auto minmax(0, 1fr) auto',
    alignItems: 'center',
    columnGap: space.lg,
    rowGap: space.sm,
    padding: space.xl,
    borderRadius: radius.md,
    backgroundColor: colors.panel,
    color: colors.fg,
    textDecoration: 'none',
    fontFamily: font.sans,
    minWidth: 0,
    WebkitTapHighlightColor: 'transparent',
    transitionProperty: 'transform',
    transitionDuration: duration.quick,
    transform: { default: 'none', ':active': 'scale(0.985)' },
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.focus}` },
  },
  body: { display: 'grid', gap: 2, minWidth: 0 },
  title: { fontSize: type.headline, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  // the line that streams: each new step rises into place
  step: {
    fontSize: type.subhead,
    color: colors.info,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    animationName: rise,
    animationDuration: duration.slow,
    animationTimingFunction: 'cubic-bezier(0.2, 0.9, 0.3, 1)',
  },
  waits: { color: colors.warn },
  end: { display: 'grid', justifyItems: 'end', gap: 2 },
  elapsed: { fontSize: type.footnote, color: colors.muted, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
  chevron: { color: colors.faint },
  // how far along: a segment per step, the current one sweeping while it works
  track: { gridColumnStart: 1, gridColumnEnd: -1, display: 'grid', gridAutoFlow: 'column', gridAutoColumns: '1fr', gap: 3 },
  seg: { position: 'relative', height: 4, borderRadius: 2, backgroundColor: colors.idleSoft, overflow: 'hidden' },
  done: { backgroundColor: colors.info },
  now: {
    backgroundColor: { default: colors.infoSoft },
    '::after': {
      content: '""',
      position: 'absolute',
      inset: 0,
      backgroundColor: colors.info,
      animationName: { default: sweep, [media.still]: 'none' },
      animationDuration: '1.6s',
      animationIterationCount: 'infinite',
      animationTimingFunction: 'ease-in-out',
    },
  },
  labels: {
    gridColumnStart: 1,
    gridColumnEnd: -1,
    display: 'grid',
    gridAutoFlow: 'column',
    gridAutoColumns: 'minmax(0, 1fr)',
    gap: 3,
    fontSize: type.footnote,
    color: colors.muted,
  },
  // a narrow phone clips a long step name rather than running it into the next
  label: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', paddingInlineEnd: 2 },
  labelNow: { color: colors.fg, fontWeight: 600 },
});

export interface LiveCardProps {
  mark: ReactNode;
  title: string;
  /** Where it stands now, in a line: it changes in place as the work goes on. */
  step: string;
  /** It waits on someone rather than working. */
  waiting?: boolean;
  elapsed?: string;
  /** The steps it goes through and the one it is on (0-based). */
  steps?: readonly string[];
  at?: number;
  to: string;
}

export function LiveCard({ mark, title, step, waiting, elapsed, steps, at = 0, to }: LiveCardProps) {
  return (
    <Link to={to} {...stylex.props(styles.card)} aria-label={`${title}: ${step}`}>
      {mark}
      <span {...stylex.props(styles.body)}>
        <span {...stylex.props(styles.title)}>{title}</span>
        <span key={step} aria-live="polite" {...stylex.props(styles.step, waiting && styles.waits)}>
          {step}
        </span>
      </span>
      <span {...stylex.props(styles.end)}>
        <Icon name="forward" {...stylex.props(styles.chevron)} />
        {elapsed && <span {...stylex.props(styles.elapsed)}>{elapsed}</span>}
      </span>
      {steps && steps.length > 1 && (
        <>
          <span aria-hidden {...stylex.props(styles.track)}>
            {steps.map((s, i) => (
              <span
                key={s}
                {...stylex.props(
                  styles.seg,
                  i < at && styles.done,
                  i === at && !waiting && styles.now,
                  i === at && waiting && styles.done,
                )}
              />
            ))}
          </span>
          <span aria-hidden {...stylex.props(styles.labels)}>
            {steps.map((s, i) => (
              <span key={s} {...stylex.props(styles.label, i === at && styles.labelNow)}>
                {s}
              </span>
            ))}
          </span>
        </>
      )}
    </Link>
  );
}
