import * as stylex from '@stylexjs/stylex';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { colors, font, media, radius, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';

// Layout and text for screens: screens never style anything themselves (DESIGN.md), they compose these.

const styles = stylex.create({
  stack: { display: 'grid', alignContent: 'start', minWidth: 0 },
  // between groups: 26 on a phone (iOS's grouped spacing), 32 on a desktop
  stackGroup: { gap: { default: 26, [media.desktop]: space.huge } },
  stackSection: { gap: space.lg },
  stackTight: { gap: space.md },
  stackNone: { gap: 0 },
  inline: { display: 'flex', alignItems: 'center', minWidth: 0 },
  wrap: { flexWrap: 'wrap' },
  between: { justifyContent: 'space-between' },
  end: { justifyContent: 'flex-end' },
  gapSm: { gap: space.sm },
  gapMd: { gap: space.md },
  gapLg: { gap: space.lg },
  grow: { flexGrow: 1, minWidth: 0 },
  // two or three columns on a desktop, one on a phone
  columns: {
    display: 'grid',
    gap: { default: 26, [media.desktop]: space.xxl },
    gridTemplateColumns: { default: 'minmax(0, 1fr)', [media.desktop]: 'repeat(auto-fit, minmax(320px, 1fr))' },
    alignItems: 'start',
  },
  // the text roles (DESIGN.md's type scale)
  text: { margin: 0, fontFamily: font.sans, minWidth: 0 },
  title: { fontSize: type.title, lineHeight: 1.27, fontWeight: 700, letterSpacing: '-0.01em' },
  section: { fontSize: type.section, lineHeight: 1.25, fontWeight: 700, letterSpacing: '-0.005em' },
  headline: { fontSize: type.headline, lineHeight: 1.3, fontWeight: 600 },
  body: { fontSize: type.body, lineHeight: 1.35 },
  subhead: { fontSize: type.subhead, lineHeight: 1.33 },
  footnote: { fontSize: type.footnote, lineHeight: 1.38 },
  fg: { color: colors.fg },
  muted: { color: colors.muted },
  accent: { color: colors.accent },
  ok: { color: colors.ok },
  warn: { color: colors.warn },
  bad: { color: colors.bad },
  info: { color: colors.info },
  clamp: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  pretty: { textWrap: 'pretty' },
  tabular: { fontVariantNumeric: 'tabular-nums' },
  // IDs and code only (ENG-4, /scout)
  mono: { fontFamily: font.mono, fontSize: '0.88em', letterSpacing: '-0.01em' },
  kbd: {
    display: 'inline-grid',
    placeItems: 'center',
    minWidth: 18,
    height: 18,
    paddingInline: 4,
    borderRadius: radius.xs,
    backgroundColor: colors.idleSoft,
    color: colors.muted,
    fontFamily: font.sans,
    fontSize: 11,
    fontWeight: 600,
  },
  // the home-style section header: a 20/700 title, a quiet count, "See all" at the end
  head: { display: 'flex', alignItems: 'baseline', gap: space.md, paddingInline: space.xs, minWidth: 0 },
  count: { color: colors.muted, fontWeight: 600, fontVariantNumeric: 'tabular-nums' },
  seeAll: {
    marginInlineStart: 'auto',
    color: colors.accent,
    fontSize: type.body,
    textDecoration: 'none',
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.focus}` },
    borderRadius: radius.xs,
  },
  hidden: {
    position: 'absolute',
    width: 1,
    height: 1,
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
  },
});

type Gap = 'group' | 'section' | 'tight' | 'none';

/** Things one under another: `group` between groups of rows, `section` inside one, `tight` for lines of a card. */
export function Stack({ gap = 'group', label, children }: { gap?: Gap; label?: string; children: ReactNode }) {
  const gaps = { group: styles.stackGroup, section: styles.stackSection, tight: styles.stackTight, none: styles.stackNone };
  return (
    <div aria-label={label} role={label ? 'group' : undefined} {...stylex.props(styles.stack, gaps[gap])}>
      {children}
    </div>
  );
}

/** Things side by side, centred on a line. */
export function Inline({
  gap = 'md',
  wrap,
  justify,
  grow,
  children,
}: {
  gap?: 'sm' | 'md' | 'lg';
  wrap?: boolean;
  justify?: 'between' | 'end';
  grow?: boolean;
  children: ReactNode;
}) {
  const gaps = { sm: styles.gapSm, md: styles.gapMd, lg: styles.gapLg };
  return (
    <div {...stylex.props(styles.inline, gaps[gap], wrap && styles.wrap, justify && styles[justify], grow && styles.grow)}>
      {children}
    </div>
  );
}

/** Groups side by side on a desktop, one under another on a phone. */
export const Columns = ({ children }: { children: ReactNode }) => <div {...stylex.props(styles.columns)}>{children}</div>;

export type TextStyle = 'title' | 'section' | 'headline' | 'body' | 'subhead' | 'footnote';
export type TextTone = 'fg' | 'muted' | 'accent' | 'ok' | 'warn' | 'bad' | 'info';

/** A run of text in one of the type scale's styles. One line (`clamp`) or wrapping prettily. */
export function Text({
  as: Tag = 'p',
  variant = 'body',
  tone = 'fg',
  clamp,
  tabular,
  id,
  children,
}: {
  as?: 'p' | 'span' | 'h2' | 'h3' | 'div';
  variant?: TextStyle;
  tone?: TextTone;
  clamp?: boolean;
  tabular?: boolean;
  id?: string;
  children: ReactNode;
}) {
  return (
    <Tag
      id={id}
      {...stylex.props(
        styles.text,
        styles[variant],
        styles[tone],
        clamp ? styles.clamp : styles.pretty,
        tabular && styles.tabular,
      )}
    >
      {children}
    </Tag>
  );
}

/** An identifier or code: ENG-4, /scout, a container name. Never for times or counts. */
export const Mono = ({ children }: { children: ReactNode }) => <span {...stylex.props(styles.mono)}>{children}</span>;

/** A key, in a desktop's shortcut hint. */
export const Kbd = ({ children }: { children: ReactNode }) => <kbd {...stylex.props(styles.kbd)}>{children}</kbd>;

/** Read by screen readers, not shown. */
export const Hidden = ({ children }: { children: ReactNode }) => <span {...stylex.props(styles.hidden)}>{children}</span>;

/** A home-style section header: its title, how many, and "See all" when there is more than shown. */
export function SectionHeader({ title, count, to, id }: { title: string; count?: number; to?: string; id?: string }) {
  return (
    <div {...stylex.props(styles.head)}>
      <h2 id={id} {...stylex.props(styles.text, styles.section)}>
        {title}
      </h2>
      {count !== undefined && count > 0 && <span {...stylex.props(styles.text, styles.section, styles.count)}>{count}</span>}
      {to && (
        <Link to={to} {...stylex.props(styles.seeAll)}>
          See all
        </Link>
      )}
    </div>
  );
}
