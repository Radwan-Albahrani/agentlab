import * as stylex from '@stylexjs/stylex';
import { colors, radius, space, text } from '../theme/tokens.stylex';

// Linear's issue marks, drawn small and crisp: a priority's bars and a status's circle. Each carries its name for a
// screen reader unless `decorative` (when a word beside it already says it).

const styles = stylex.create({
  svg: { display: 'block', flexShrink: 0, overflow: 'visible' },
  muted: { color: colors.muted },
  urgent: { color: colors.bad },
  tint: (color: string) => ({ color }),
  // a status's own colour can be pale (Linear's light grey for Todo): its edges lean towards the text colour to stay seen
  ink: { stroke: `color-mix(in srgb, currentColor 78%, ${colors.fg})` },
  rim: { stroke: `color-mix(in srgb, currentColor 70%, ${colors.fg})`, strokeWidth: 0.75 },
  fill: { fill: 'currentColor' },
  onFill: { stroke: colors.panel },
  knock: { fill: colors.panel },
  pill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xs,
    minWidth: 0,
    maxWidth: '100%',
    height: 22,
    paddingInline: space.sm,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    color: colors.muted,
    fontSize: text.xs,
    fontWeight: 500,
    whiteSpace: 'nowrap',
  },
  pillText: { overflow: 'hidden', textOverflow: 'ellipsis' },
  dot: { width: 8, height: 8, flexShrink: 0, borderRadius: '50%' },
  dotColor: (color: string) => ({ backgroundColor: color }),
});

/** A label's colour, a small dot (in a picker's row, or several side by side). */
export const LabelDot = ({ color }: { color: string }) => (
  <span {...stylex.props(styles.dot, styles.dotColor(color))} aria-hidden />
);

/** A label as Linear shows one on an issue: its colour's dot and its name in a quiet pill. */
export const LabelPill = ({ name, color }: { name: string; color: string }) => (
  <span {...stylex.props(styles.pill)}>
    <LabelDot color={color} />
    <span {...stylex.props(styles.pillText)}>{name}</span>
  </span>
);

const named = (label: string, decorative?: boolean) =>
  decorative ? { 'aria-hidden': true as const } : { role: 'img' as const, 'aria-label': label };

/** Priority as Linear draws it: none three dim dashes, urgent a filled square with "!", high to low three bars with
 * 3, 2 or 1 filled. */
export function PriorityIcon({
  priority,
  label,
  size = 16,
  decorative,
}: {
  priority: 0 | 1 | 2 | 3 | 4;
  label: string;
  size?: number;
  decorative?: boolean;
}) {
  const a = named(label, decorative);
  if (priority === 1)
    return (
      <svg {...stylex.props(styles.svg, styles.urgent)} width={size} height={size} viewBox="0 0 16 16" {...a}>
        <rect x="1.5" y="1.5" width="13" height="13" rx="3.5" fill="currentColor" />
        <rect x="7.1" y="4" width="1.8" height="5.6" rx=".9" {...stylex.props(styles.knock)} />
        <circle cx="8" cy="11.6" r="1.05" {...stylex.props(styles.knock)} />
      </svg>
    );
  if (priority === 0)
    return (
      <svg {...stylex.props(styles.svg, styles.muted)} width={size} height={size} viewBox="0 0 16 16" {...a}>
        {[1.5, 6.5, 11.5].map((x) => (
          <rect key={x} x={x} y="7.25" width="3" height="1.5" rx=".75" fill="currentColor" opacity=".55" />
        ))}
      </svg>
    );
  const on = 5 - priority;
  return (
    <svg {...stylex.props(styles.svg, styles.muted)} width={size} height={size} viewBox="0 0 16 16" {...a}>
      {[0, 1, 2].map((i) => (
        <rect
          key={i}
          x={1.5 + i * 5}
          y={14 - (6 + i * 3.5)}
          width="3"
          height={6 + i * 3.5}
          rx="1"
          fill="currentColor"
          opacity={i < on ? 1 : 0.28}
        />
      ))}
    </svg>
  );
}

/** A pie of `fill` (0 to 1) around (7, 7), radius `r`, from twelve o'clock clockwise. */
function pie(fill: number, r: number): string {
  if (fill >= 1) return `M7 ${7 - r}a${r} ${r} 0 1 1 0 ${2 * r}a${r} ${r} 0 1 1 0 ${-2 * r}z`;
  const a = fill * 2 * Math.PI;
  const x = 7 + r * Math.sin(a);
  const y = 7 - r * Math.cos(a);
  return `M7 7V${7 - r}A${r} ${r} 0 ${fill > 0.5 ? 1 : 0} 1 ${x.toFixed(3)} ${y.toFixed(3)}z`;
}

/** A status as Linear draws it, in its own colour: backlog a dashed circle, unstarted an empty one, started a circle
 * with a pie of `fill`, completed filled with a check, canceled filled with a cross. */
export function StatusIcon({
  shape,
  fill = 0,
  color,
  label,
  size = 14,
  decorative,
}: {
  shape: 'dashed' | 'empty' | 'pie' | 'check' | 'cross';
  fill?: number;
  color: string;
  label: string;
  size?: number;
  decorative?: boolean;
}) {
  const ring = { ...stylex.props(styles.ink), fill: 'none', strokeWidth: 1.5 };
  return (
    <svg
      {...stylex.props(styles.svg, styles.tint(color))}
      width={size}
      height={size}
      viewBox="0 0 14 14"
      {...named(label, decorative)}
    >
      {shape === 'dashed' && <circle cx="7" cy="7" r="5.75" {...ring} strokeDasharray="1.4 1.62" />}
      {(shape === 'empty' || shape === 'pie') && <circle cx="7" cy="7" r="5.75" {...ring} />}
      {shape === 'pie' && <path d={pie(fill, 2.9)} {...stylex.props(styles.fill)} />}
      {(shape === 'check' || shape === 'cross') && (
        <>
          <circle cx="7" cy="7" r="6.5" {...stylex.props(styles.fill, styles.rim)} />
          <path
            d={shape === 'check' ? 'M4.3 7.2l1.8 1.8 3.7-3.9' : 'M4.9 4.9l4.2 4.2M9.1 4.9l-4.2 4.2'}
            fill="none"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            {...stylex.props(styles.onFill)}
          />
        </>
      )}
    </svg>
  );
}
