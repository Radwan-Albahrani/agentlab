import * as stylex from '@stylexjs/stylex';
import { Meter as MeterRoot, MeterIndicator, MeterTrack } from '@ui-sdk/react/meter';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { Tone as HubTone } from '../api/types';
import { hueTheme } from '../theme/hues';
import { agent, colors, font, radius, space, text } from '../theme/tokens.stylex';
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
    paddingInline: space.xxs,
    borderRadius: radius.xs,
    fontFamily: font.mono,
    fontSize: text.xxs,
    fontWeight: 600,
    // amber: something here waits on you
    backgroundColor: colors.accent,
    color: colors.accentFg,
  },
  // a squared status tag in mono capitals
  pill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xs,
    fontSize: text.xs,
    fontWeight: 500,
    paddingBlock: 1,
    paddingInline: space.sm,
    borderRadius: radius.lg,
    whiteSpace: 'nowrap',
    backgroundColor: colors.idleSoft,
    color: colors.muted,
  },
  ok: { backgroundColor: colors.okSoft, color: colors.ok },
  warn: { backgroundColor: colors.warnSoft, color: colors.warn },
  bad: { backgroundColor: colors.badSoft, color: colors.bad },
  info: { backgroundColor: colors.infoSoft, color: colors.info },
  idle: {},
  dot: { width: 7, height: 7, flexShrink: 0, display: 'inline-block' },
  dotOk: { backgroundColor: colors.ok },
  dotBad: { backgroundColor: colors.bad },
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
  badgeXs: { width: 20, height: 20, fontSize: text.xxs, borderRadius: radius.xs },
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
  tag: {
    fontSize: text.xxs,
    fontWeight: 500,
    whiteSpace: 'nowrap',
    paddingBlock: space.xxxs,
    paddingInline: space.sm,
    borderRadius: radius.xs,
    backgroundColor: colors.sunk,
    color: colors.muted,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    verticalAlign: 1,
    marginInlineStart: space.xs,
  },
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
  faceRing: { boxShadow: `0 0 0 2px ${colors.panel}` },
  faces: { display: 'inline-flex', alignItems: 'center', flexShrink: 0 },
  overlap: { marginInlineStart: { default: -6, ':first-child': 0 } },
  more: { fontSize: text.xxs, letterSpacing: '-.02em' },
});

export function Pill({ tone = 'idle', dot, children }: { tone?: Tone; dot?: boolean; children: ReactNode }) {
  return (
    <span {...stylex.props(styles.pill, styles[tone])}>
      {dot && <PulseDot steady={tone !== 'info'} />}
      {children}
    </span>
  );
}

export const Count = ({ n }: { n: number }) => <span {...stylex.props(styles.count)}>{n}</span>;

export const Dot = ({ ok }: { ok: boolean }) => <i {...stylex.props(styles.dot, ok ? styles.dotOk : styles.dotBad)} />;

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

const BADGE_SIZE = { '': null, xs: styles.badgeXs, sm: styles.badgeSm, xl: styles.badgeXl };

export const Badge = ({ name, size = '' }: { name: string; size?: keyof typeof BADGE_SIZE }) => (
  <span {...stylex.props(hueTheme(name), styles.badge, BADGE_SIZE[size])}>{name.charAt(0).toUpperCase()}</span>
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
  const look = stylex.props(styles.face, styles.faceSize(size), ring && styles.faceRing);
  return src ? (
    <img {...look} src={src} alt="" title={name} loading="lazy" />
  ) : (
    <span {...look} title={name} aria-hidden="true">
      {name.charAt(0).toUpperCase()}
    </span>
  );
}

/** Overlapping faces, at most `max`, then "+n". */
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
  return (
    <span {...stylex.props(styles.faces)} title={people.map((p) => p.name).join(', ')}>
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
  );
}

export const Tag = ({ children }: { children: ReactNode }) => <span {...stylex.props(styles.tag)}>{children}</span>;

export function Chip({ to, warn, avatar, children }: { to?: string; warn?: boolean; avatar?: boolean; children: ReactNode }) {
  const props = stylex.props(styles.chip, !!to && styles.chipLink, warn && styles.chipWarn, avatar && styles.chipAvatar);
  return to ? (
    <Link {...props} to={to}>
      {children}
    </Link>
  ) : (
    <span {...props}>{children}</span>
  );
}
