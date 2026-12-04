import * as stylex from '@stylexjs/stylex';
import { Meter as MeterRoot, MeterIndicator, MeterTrack } from '@ui-sdk/react/meter';
import { Avatar as KitAvatar, Pill as KitPill, Tag as KitTag } from 'liquid-glass-ui-sdk';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { AgentOnline, Tone as HubTone } from '../api/types';
import { ONLINE } from '../lib/agentState';
import { hueTheme, isHostAgent } from '../theme/hues';
import { agent, colors, font, media, radius, space, text } from '../theme/tokens.stylex';
import { Peek } from './Button';
import { Icon } from './Icon';
import { PulseDot } from './motion';

/** The hub's tones (api/types), less its '' for "none". */
export type Tone = Exclude<HubTone, ''>;

const styles = stylex.create({
  count: {
    display: 'inline-grid',
    placeItems: 'center',
    minWidth: 18,
    height: 18,
    paddingInline: space.xs,
    borderRadius: radius.pill,
    fontSize: text.xxs,
    fontWeight: 600,
    fontVariantNumeric: 'tabular-nums',
    // blue: something here waits on you
    backgroundColor: colors.accent,
    color: colors.accentFg,
  },
  // up is a filled dot, down a hollow ring: the shape says it, not just the colour
  dot: { width: 8, height: 8, flexShrink: 0, display: 'inline-block', borderRadius: '50%', boxSizing: 'border-box' },
  dotOk: { backgroundColor: colors.ok },
  dotBad: { borderWidth: 2, borderStyle: 'solid', borderColor: colors.bad },
  dotWarn: { borderWidth: 2, borderStyle: 'dashed', borderColor: colors.warn },
  hidden: {
    position: 'absolute',
    width: 1,
    height: 1,
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
  },
  meter: {
    height: 6,
    borderRadius: radius.xs,
    backgroundColor: colors.sunk,
    overflow: 'hidden',
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
  },
  meterBig: { height: 12 },
  fill: { height: '100%', transition: 'width .4s' },
  fillOk: { backgroundColor: colors.ok },
  fillWarn: { backgroundColor: colors.warn },
  fillBad: { backgroundColor: colors.bad },
  badge: {
    width: 36,
    height: 36,
    borderRadius: radius.md,
    display: 'inline-grid',
    placeItems: 'center',
    fontFamily: font.mono,
    fontWeight: 600,
    fontSize: text.lg,
    color: colors.onFill,
    backgroundColor: agent.hue,
    flexShrink: 0,
  },
  badgeXxs: { width: 16, height: 16, fontSize: 10, borderRadius: radius.xs },
  badgeXs: { width: 20, height: 20, fontSize: text.xxs, borderRadius: radius.xs },
  badgeColor: (color: string) => ({ backgroundColor: color }),
  // the host agent's: ink on paper, inverted in dark, so no agent's colour can be mistaken for it
  hostBadge: { color: colors.bg, backgroundColor: colors.fg },
  badgeSm: { width: 24, height: 24, fontSize: text.xs, borderRadius: radius.sm },
  badgeXl: { width: 56, height: 56, fontSize: text.xxl, borderRadius: radius.xxl },
  badgePin: {
    position: 'absolute',
    right: -5,
    bottom: -5,
    width: 16,
    height: 16,
    fontSize: 9.5,
    borderRadius: radius.xs,
    boxShadow: `0 0 0 2px ${colors.panel}`,
  },
  badgePinLg: { width: 22, height: 22, fontSize: text.xs, borderRadius: radius.sm },
  avatar: {
    position: 'relative',
    width: 36,
    height: 36,
    borderRadius: radius.md,
    display: 'inline-grid',
    placeItems: 'center',
    flexShrink: 0,
    color: agent.hue,
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: `color-mix(in srgb, ${agent.hue} 55%, ${colors.line})`,
  },
  avatarSm: { width: 30, height: 30, borderRadius: radius.sm },
  avatarLg: { width: 56, height: 56, borderRadius: radius.xxl },
  chip: {
    fontSize: text.xs,
    fontWeight: 600,
    paddingBlock: space.xxxs,
    paddingInline: space.sm,
    borderRadius: radius.sm,
    backgroundColor: colors.sunk,
    color: colors.muted,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xs,
  },
  chipLink: {
    color: { default: colors.muted, ':hover': colors.fg },
    borderColor: { default: colors.line, ':hover': colors.line2 },
    minHeight: { default: null, [media.coarse]: 44 },
  },
  chipButton: {
    appearance: 'none',
    // a chip's size, a finger's target still
    minHeight: { default: 0, [media.coarse]: 30 },
    lineHeight: 1.4,
    fontFamily: 'inherit',
    cursor: 'pointer',
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.accent}` },
    outlineOffset: 2,
  },
  chipWarn: { backgroundColor: colors.warnSoft, borderColor: 'transparent', color: colors.warn },
  chipAvatar: { paddingBlock: space.xxs, paddingInlineStart: space.xxs, paddingInlineEnd: space.md, gap: space.sm },
  face: {
    display: 'inline-grid',
    placeItems: 'center',
    flexShrink: 0,
    borderRadius: '50%',
    objectFit: 'cover',
    fontFamily: font.mono,
    fontWeight: 600,
    color: colors.muted,
    backgroundColor: colors.raised,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line2,
  },
  faceSize: (px: number) => ({ width: `${px}px`, height: `${px}px`, fontSize: `${Math.round(px * 0.45)}px` }),
  faceBox: { display: 'inline-flex', flexShrink: 0, borderRadius: '50%' },
  faceRing: { boxShadow: `0 0 0 2px ${colors.panel}` },
  faces: { display: 'inline-flex', alignItems: 'center', flexShrink: 0 },
  overlap: { marginInlineStart: { default: -6, ':first-child': 0 } },
  more: { fontSize: text.xxs, letterSpacing: '-.02em' },
});

/** The kit's status word on its tint; `dot` adds the live dot (breathing while it runs). */
export function Pill({ tone = 'idle', dot, children }: { tone?: Tone; dot?: boolean; children: ReactNode }) {
  return (
    <KitPill tone={tone}>
      {dot && <PulseDot steady={tone !== 'info'} />}
      {children}
    </KitPill>
  );
}

export const Count = ({ n }: { n: number }) => <span {...stylex.props(styles.count)}>{n}</span>;

/** `warn`: neither up nor down (starting, not answering): a dashed amber ring, `word` says which. */
export const Dot = ({ ok, warn, word }: { ok: boolean; warn?: boolean; word?: string }) => (
  <>
    <i aria-hidden {...stylex.props(styles.dot, warn ? styles.dotWarn : ok ? styles.dotOk : styles.dotBad)} />
    <span {...stylex.props(styles.hidden)}> {word ?? (ok ? 'up' : 'down')}</span>
  </>
);

/** An agent's dot: green only when it answers (lib/agentState ONLINE). */
export function AgentDot({ state }: { state: AgentOnline }) {
  const s = ONLINE[state];
  return <Dot ok={s.tone === 'ok'} warn={s.tone === 'warn'} word={s.label.toLowerCase()} />;
}

/** `share`: a part of a whole (e.g. votes), so it never turns warn / bad when full. */
/** `label` names it for screen readers; the text beside it usually says the same. */
export function Meter({ pct, big, share, label = 'Used' }: { pct: number; big?: boolean; share?: boolean; label?: string }) {
  const tone = share ? styles.fillOk : pct >= 90 ? styles.fillBad : pct >= 75 ? styles.fillWarn : styles.fillOk;
  return (
    <MeterRoot value={Number(pct.toFixed(1))} aria-label={label}>
      <MeterTrack {...stylex.props(styles.meter, big && styles.meterBig)}>
        <MeterIndicator {...stylex.props(styles.fill, tone)} />
      </MeterTrack>
    </MeterRoot>
  );
}

const BADGE_SIZE = { '': null, xxs: styles.badgeXxs, xs: styles.badgeXs, sm: styles.badgeSm, xl: styles.badgeXl };

const HOST_GLYPH = { '': 20, xxs: 11, xs: 13, sm: 15, xl: 30 };

/** An agent's square with its initial, in its colour; `color` gives a companion's own (Docket's personas). The host
 *  agent's is the machine's: ink with a server glyph, set apart from the people's coloured initials. */
export const Badge = ({ name, size = '', color }: { name: string; size?: keyof typeof BADGE_SIZE; color?: string }) =>
  isHostAgent(name) && color === undefined ? (
    <span {...stylex.props(styles.badge, BADGE_SIZE[size], styles.hostBadge)}>
      <svg
        width={HOST_GLYPH[size]}
        height={HOST_GLYPH[size]}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M5 3.5h14A1.5 1.5 0 0 1 20.5 5v4.5A1.5 1.5 0 0 1 19 11H5a1.5 1.5 0 0 1-1.5-1.5V5A1.5 1.5 0 0 1 5 3.5zM5 13h14a1.5 1.5 0 0 1 1.5 1.5V19a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 19v-4.5A1.5 1.5 0 0 1 5 13zM7.5 7.25h.5M7.5 16.75h.5M11.5 7.25h5M11.5 16.75h5" />
      </svg>
    </span>
  ) : (
    <span {...stylex.props(hueTheme(name), styles.badge, BADGE_SIZE[size], color !== undefined && styles.badgeColor(color))}>
      {name.charAt(0).toUpperCase()}
    </span>
  );

export function CompanionAvatar({ profile, size = '' }: { profile: string; size?: '' | 'sm' | 'lg' }) {
  return (
    <span {...stylex.props(hueTheme(profile), styles.avatar, size === 'sm' && styles.avatarSm, size === 'lg' && styles.avatarLg)}>
      <Icon name="bot" size={size === 'lg' ? 28 : size === 'sm' ? 16 : 19} />
      <span {...stylex.props(styles.badge, styles.badgePin, size === 'lg' && styles.badgePinLg)}>
        {profile.charAt(0).toUpperCase()}
      </span>
    </span>
  );
}

/** A person's round picture (people are round, agents square), or their initial when there is none. */
export function Avatar({ name, src, size = 22, ring }: { name: string; src?: string; size?: number; ring?: boolean }) {
  return (
    <span {...stylex.props(styles.faceBox, ring && styles.faceRing)}>
      <KitAvatar name={name} src={src} size={size} />
    </span>
  );
}

/** Overlapping faces, at most `max`, then "+n"; a tap (or hover) names them all. */
export function Faces({
  people,
  max = 5,
  size = 22,
}: {
  people: { name: string; avatar?: string }[];
  max?: number;
  size?: number;
}) {
  const extra = people.length - max;
  const names = people.map((p) => p.name).join(', ');
  return (
    <Peek tip={names}>
      <span {...stylex.props(styles.hidden)}>{names}</span>
      <span {...stylex.props(styles.faces)} aria-hidden>
        {people.slice(0, max).map((p, i) => (
          <span key={`${p.name}-${i}`} {...stylex.props(styles.overlap)}>
            <Avatar name={p.name} src={p.avatar} size={size} ring />
          </span>
        ))}
        {extra > 0 && (
          <span {...stylex.props(styles.overlap)}>
            <span {...stylex.props(styles.face, styles.faceSize(size), styles.faceRing, styles.more)}>+{extra}</span>
          </span>
        )}
      </span>
    </Peek>
  );
}

export const Tag = KitTag;

export function Chip({
  to,
  onPress,
  warn,
  avatar,
  children,
}: {
  to?: string;
  onPress?: () => void; // a button that opens something on the page
  warn?: boolean;
  avatar?: boolean;
  children: ReactNode;
}) {
  const props = stylex.props(
    styles.chip,
    (!!to || !!onPress) && styles.chipLink,
    !!onPress && styles.chipButton,
    warn && styles.chipWarn,
    avatar && styles.chipAvatar,
  );
  if (onPress)
    return (
      <button type="button" {...props} onClick={onPress}>
        {children}
      </button>
    );
  return to ? (
    <Link {...props} to={to}>
      {children}
    </Link>
  ) : (
    <span {...props}>{children}</span>
  );
}
