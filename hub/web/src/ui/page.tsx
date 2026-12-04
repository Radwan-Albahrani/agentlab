import * as stylex from '@stylexjs/stylex';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { hueTheme } from '../theme/hues';
import { colors, font, media, radius, space, text } from '../theme/tokens.stylex';
import { Button } from './Button';
import { type Section as SectionChoice, SectionTitle } from './chrome';
import { Icon } from './Icon';
import { Card } from './Card';
import { Num } from './motion';
import type { Tone } from './status';

const pulse = stylex.keyframes({ '50%': { opacity: 0.45 } });

const styles = stylex.create({
  head: { display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: space.xl, flexWrap: 'wrap' },
  headMain: { display: 'flex', alignItems: 'center', gap: space.xl, minWidth: 0 },
  // one round button at the end: the lede wraps rather than the button
  headMainBeside: { flexGrow: 1, flexBasis: 0 },
  headIcon: {
    width: 44,
    height: 44,
    flexShrink: 0,
    display: 'grid',
    placeItems: 'center',
    borderRadius: radius.lg,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line2,
    backgroundColor: colors.panel,
    color: colors.accent,
  },
  kicker: {
    fontSize: text.xs,
    color: colors.faint,
  },
  // the large title: the phone's bar shrinks and fades it from its foot as the page scrolls
  h1: {
    fontFamily: font.display,
    fontSize: text.display,
    fontWeight: 700,
    lineHeight: 1.1,
    letterSpacing: '-.01em',
    transformOrigin: '0 100%',
    marginBlockStart: space.xxs,
    marginBlockEnd: space.xs,
    marginInline: 0,
    textWrap: 'balance',
    display: 'flex',
    alignItems: 'center',
    gap: space.md,
    flexWrap: 'wrap',
  },
  headCompact: { alignItems: 'center', flexWrap: 'nowrap' },
  h1Compact: { fontSize: text.xl, fontWeight: 650, marginBlock: 0, letterSpacing: 0 },
  lede: { margin: 0, color: colors.muted, maxWidth: '72ch', fontSize: text.body },
  actions: { display: 'flex', gap: space.sm, flexWrap: 'wrap' },
  section: { display: 'grid', gap: space.lg, minWidth: 0, scrollMarginTop: 80 },
  // a plain heading, a quiet line beside it, its action at the right
  sectionHead: { display: 'flex', alignItems: 'center', gap: space.lg, flexWrap: 'wrap', minHeight: 30 },
  // a long list's head stays in sight under the phone's bar while its rows scroll by
  sectionHeadSticky: {
    position: 'sticky',
    // under the phone's bar (the page's own top padding, less a little)
    top: { default: 0, [media.nav]: 'calc(env(safe-area-inset-top) + 56px)' },
    // over the scroll edge's blur (15), under the bar's circles (20)
    zIndex: 16,
    paddingBlock: space.xxs,
    marginBlock: `calc(-1 * ${space.xxs})`,
    backgroundColor: colors.bg,
  },
  spacer: { flex: '1' },
  h2: { margin: 0, fontSize: text.body, fontWeight: 600, color: colors.fg },
  sectionTitle: { display: 'flex', alignItems: 'center', gap: space.sm, color: colors.faint },
  sub: { margin: 0, color: colors.faint, fontSize: text.sm },
  hero: {
    display: 'flex',
    gap: space.xxxl,
    alignItems: 'center',
    paddingBlock: space.xxxl,
    paddingInline: space.huge,
    borderRadius: radius.xl,
    flexWrap: 'wrap',
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    backgroundColor: colors.panel,
  },
  heroText: { flex: '1', minWidth: 220 },
  heroTitle: {
    fontFamily: font.display,
    fontSize: text.display,
    fontWeight: 700,
    transformOrigin: '0 100%',
    lineHeight: 1.1,
    marginBlock: space.xxs,
    marginInline: 0,
    display: 'flex',
    alignItems: 'center',
    gap: space.md,
    flexWrap: 'wrap',
  },
  // a cell of a number strip (Tiles draws the hairlines between cells)
  stat: {
    position: 'relative',
    backgroundColor: colors.panel,
    boxShadow: `0 0 0 1px ${colors.line}`,
    paddingBlock: space.xl,
    paddingInline: space.xxl,
    display: 'grid',
    gap: space.xxs,
    alignContent: 'start',
    transitionProperty: 'background-color',
    transitionDuration: '140ms',
  },
  statLink: { backgroundColor: { default: colors.panel, ':hover': colors.hover } },
  statLabel: { fontSize: text.sm, color: colors.muted, display: 'flex', alignItems: 'center', gap: space.xs },
  statValue: {
    fontFamily: font.mono,
    fontSize: { default: text.display, [media.phone]: text.xxl },
    fontWeight: 500,
    letterSpacing: '-.03em',
    lineHeight: 1.1,
    fontVariantNumeric: 'tabular-nums',
  },
  statSub: { fontSize: text.sm, color: colors.faint, minHeight: 18 },
  ok: { color: colors.ok },
  warn: { color: colors.warn },
  bad: { color: colors.bad },
  info: { color: colors.info },
  idle: {},
  toneDot: { width: 7, height: 7, backgroundColor: 'currentColor', display: 'inline-block' },
  small: { fontSize: text.base, color: colors.faint, fontWeight: 400, letterSpacing: 0, marginInlineStart: 3 },
  empty: { display: 'flex', gap: space.xl, alignItems: 'center', padding: space.xxxl, color: colors.muted },
  emptyIcon: {
    color: colors.faint,
    display: 'grid',
    placeItems: 'center',
    width: 36,
    height: 36,
    flexShrink: 0,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: colors.line2,
  },
  emptyOk: { color: colors.ok, borderStyle: 'solid', borderColor: colors.okLine },
  callout: {
    display: 'flex',
    alignItems: 'center',
    gap: space.lg,
    flexWrap: 'wrap',
    paddingBlock: space.lg,
    paddingInline: space.xxl,
    borderRadius: radius.xl,
    borderWidth: 1,
    borderStyle: 'solid',
    backgroundColor: colors.panel,
    minWidth: 0,
  },
  calloutWarn: { borderColor: colors.warnLine },
  calloutBad: { borderColor: colors.badLine },
  calloutInfo: { borderColor: colors.infoLine },
  calloutIcon: { width: 32, height: 32, flexShrink: 0, display: 'grid', placeItems: 'center', borderRadius: radius.lg },
  calloutIconWarn: { backgroundColor: colors.warnSoft, color: colors.warn },
  calloutIconBad: { backgroundColor: colors.badSoft, color: colors.bad },
  calloutIconInfo: { backgroundColor: colors.infoSoft, color: colors.info },
  calloutText: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 260,
    minWidth: 0,
    display: 'grid',
    gap: space.xxxs,
    overflowWrap: 'anywhere',
  },
  calloutTitle: { fontWeight: 600 },
  calloutBody: { color: colors.muted, fontSize: text.md },
  emptyTitle: { color: colors.fg, fontWeight: 600 },
  emptyText: { marginBlockStart: space.xxxs, marginBlockEnd: '0', marginInline: 0, fontSize: text.md },
  emptyAction: { marginBlockStart: space.lg },
  // with a way to start under the words, the icon stays by the title
  emptyTop: { alignItems: 'flex-start' },
  loading: { display: 'grid', gap: space.xxl },
  loadingRow: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
    gap: 1,
    backgroundColor: colors.line,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
  },
  bone: (height: number, width: string) => ({
    display: 'block',
    height,
    width,
    borderRadius: radius.md,
    backgroundColor: colors.panel,
    animationName: pulse,
    animationDuration: '1.4s',
    animationIterationCount: 'infinite',
  }),
});

export function PageHead({
  title,
  sub,
  right,
  eyebrow,
  icon,
  beside,
  compact,
}: {
  title: ReactNode;
  sub?: ReactNode;
  right?: ReactNode;
  eyebrow?: ReactNode;
  icon?: string;
  beside?: boolean; // `right` stays beside the title, never wrapped under it
  compact?: boolean; // a work surface's head (a desktop board): one small row, its tools beside the title
}) {
  return (
    <header {...stylex.props(styles.head, compact && styles.headCompact)}>
      <div {...stylex.props(styles.headMain, beside && styles.headMainBeside)}>
        {icon && (
          <span {...stylex.props(styles.headIcon)}>
            <Icon name={icon} size={22} />
          </span>
        )}
        <div>
          {eyebrow && <div {...stylex.props(styles.kicker)}>{eyebrow}</div>}
          <h1 {...stylex.props(styles.h1, compact && styles.h1Compact)}>{title}</h1>
          {sub && <p {...stylex.props(styles.lede)}>{sub}</p>}
        </div>
      </div>
      {right && <div {...stylex.props(styles.actions)}>{right}</div>}
    </header>
  );
}

/** The other things a Section can show in its place: its title becomes the switch to them. */
export interface SectionViews {
  sections: SectionChoice[];
  value: string;
  onChange: (value: string) => void;
}

/**
 * A titled part of a page. `lead` (e.g. an agent's Badge) stands before the title in place of an `icon`; `named` makes
 * it a landmark named by its title.
 */
export function Section({
  title,
  sub,
  right,
  id,
  icon,
  lead,
  named,
  views,
  sticky,
  children,
}: {
  title: string;
  sub?: ReactNode;
  right?: ReactNode;
  id?: string;
  icon?: string;
  lead?: ReactNode;
  named?: boolean;
  views?: SectionViews;
  sticky?: boolean;
  children: ReactNode;
}) {
  return (
    <section {...stylex.props(styles.section)} id={id} aria-label={named ? title : undefined}>
      <div {...stylex.props(styles.sectionHead, sticky && styles.sectionHeadSticky)}>
        <div {...stylex.props(styles.sectionTitle)}>
          {lead ?? (icon && <Icon name={icon} size={14} />)}
          <h2 {...stylex.props(styles.h2)}>{views ? <SectionTitle title={title} {...views} /> : title}</h2>
        </div>
        {sub && <p {...stylex.props(styles.sub)}>{sub}</p>}
        <span {...stylex.props(styles.spacer)} />
        {right && <div {...stylex.props(styles.actions)}>{right}</div>}
      </div>
      {children}
    </section>
  );
}

/** A Section that folds: its head (and `status`) always shows, what it holds opens in a card under a quiet Show. It
 * starts open when `defaultOpen` (something there needs you); `count` says how much it holds. */
export function FoldSection({
  title,
  icon,
  sub,
  status,
  count,
  defaultOpen = false,
  children,
}: {
  title: string;
  icon?: string;
  sub?: ReactNode;
  status?: ReactNode;
  count?: number;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <Section
      title={title}
      icon={icon}
      sub={sub}
      named
      right={
        <>
          {status}
          <Button
            label={open ? 'Hide' : count === undefined ? 'Show' : `Show ${count}`}
            variant="quiet"
            small
            onClick={() => {
              setOpen((o) => !o);
            }}
          />
        </>
      }
    >
      {open && <Card>{children}</Card>}
    </Section>
  );
}

/** An agent's page head in its colour; `eyebrow` is a quiet line above the title. */
export function Hero({
  profile,
  avatar,
  eyebrow,
  title,
  sub,
  actions,
}: {
  profile: string;
  avatar: ReactNode;
  eyebrow?: ReactNode;
  title: ReactNode;
  sub: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header {...stylex.props(hueTheme(profile), styles.hero)}>
      {avatar}
      <div {...stylex.props(styles.heroText)}>
        {eyebrow && <div {...stylex.props(styles.kicker)}>{eyebrow}</div>}
        <h1 {...stylex.props(styles.heroTitle)}>{title}</h1>
        <p {...stylex.props(styles.lede)}>{sub}</p>
      </div>
      {actions && <div {...stylex.props(styles.actions)}>{actions}</div>}
    </header>
  );
}

/** A cell of a number strip (put several in Tiles). `of` adds a quieter "/ total" or unit after the number. */
export function Stat({
  label,
  value,
  of,
  sub,
  tone = 'idle',
  to,
}: {
  label: string;
  value: ReactNode;
  of?: ReactNode;
  sub?: ReactNode;
  tone?: Tone;
  to?: string | null;
}) {
  const inner = (
    <>
      <div {...stylex.props(styles.statLabel)}>
        {tone !== 'idle' && <i {...stylex.props(styles.toneDot, styles[tone])} />}
        {label}
      </div>
      <div {...stylex.props(styles.statValue, styles[tone])}>
        {typeof value === 'number' ? <Num value={value} /> : value}
        {of && <small {...stylex.props(styles.small)}>{of}</small>}
      </div>
      <div {...stylex.props(styles.statSub)}>{sub}</div>
    </>
  );
  return to ? (
    <Link {...stylex.props(styles.stat, styles.statLink)} to={to}>
      {inner}
    </Link>
  ) : (
    <div {...stylex.props(styles.stat)}>{inner}</div>
  );
}

const CALLOUT = {
  warn: [styles.calloutWarn, styles.calloutIconWarn],
  bad: [styles.calloutBad, styles.calloutIconBad],
  info: [styles.calloutInfo, styles.calloutIconInfo],
} as const;

/** A hairline banner in its tone for what needs the person's look, with its action at the end. Without a `title`
 * the children are the message; with one they are a quieter line under it. */
export function Callout({
  tone,
  icon,
  title,
  action,
  children,
}: {
  tone: keyof typeof CALLOUT;
  icon: string;
  title?: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
}) {
  const [box, tile] = CALLOUT[tone];
  return (
    <div {...stylex.props(styles.callout, box)}>
      <span {...stylex.props(styles.calloutIcon, tile)}>
        <Icon name={icon} size={17} />
      </span>
      <div {...stylex.props(styles.calloutText)}>
        {title ? (
          <>
            <div {...stylex.props(styles.calloutTitle)}>{title}</div>
            {children && <div {...stylex.props(styles.calloutBody)}>{children}</div>}
          </>
        ) : (
          <div>{children}</div>
        )}
      </div>
      {action && <div {...stylex.props(styles.actions)}>{action}</div>}
    </div>
  );
}

/** Nothing here yet, said calmly; `action` is the way to start, under the words. */
export function Empty({
  title,
  text,
  icon = 'check',
  action,
}: {
  title: string;
  text?: string;
  icon?: string;
  action?: ReactNode;
}) {
  return (
    <div {...stylex.props(styles.empty, !!action && styles.emptyTop)}>
      <span {...stylex.props(styles.emptyIcon, icon === 'check' && styles.emptyOk)}>
        <Icon name={icon} size={18} />
      </span>
      <div>
        <b {...stylex.props(styles.emptyTitle)}>{title}</b>
        {text && <p {...stylex.props(styles.emptyText)}>{text}</p>}
        {action && <div {...stylex.props(styles.actions, styles.emptyAction)}>{action}</div>}
      </div>
    </div>
  );
}

export const EmptyCard = (props: { title: string; text?: string; icon?: string; action?: ReactNode }) => (
  <Card>
    <Empty {...props} />
  </Card>
);

/** A skeleton of a typical page (title, a number strip, a panel) while the first answer loads. */
export function Loading() {
  return (
    <div {...stylex.props(styles.loading)} aria-busy="true" aria-label="Loading">
      <span {...stylex.props(styles.bone(34, '34%'))} />
      <div {...stylex.props(styles.loadingRow)}>
        {[0, 1, 2, 3].map((i) => (
          <span key={i} {...stylex.props(styles.bone(92, '100%'))} />
        ))}
      </div>
      <span {...stylex.props(styles.bone(240, '100%'))} />
    </div>
  );
}
