import * as stylex from '@stylexjs/stylex';
import { Icon } from 'liquid-glass-ui-sdk';
import { colors, duration, font, media, radius, size, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import { cloneElement, type ReactElement, type ReactNode } from 'react';
import { AppTile } from './marks';

// The Agents page's own parts: an agent's row in the list (its status beside its name, a line of what it does, its
// companions as chips), a run's steps as a small bar, and the panel on the agent that is open beside the list.

const styles = stylex.create({
  item: { position: 'relative', display: 'grid', minWidth: 0 },
  row: {
    position: 'relative',
    display: 'grid',
    gridTemplateColumns: 'auto minmax(0, 1fr) auto',
    alignItems: 'start',
    columnGap: space.lg,
    paddingBlock: { default: space.lg, [media.desktop]: '11px' },
    paddingInlineStart: { default: space.xl, [media.desktop]: '14px' },
    paddingInlineEnd: space.xl,
    color: colors.fg,
    fontFamily: font.sans,
    textDecoration: 'none',
    textAlign: 'start',
    WebkitTapHighlightColor: 'transparent',
    outline: 'none',
    boxShadow: { default: 'none', ':focus-visible': `inset 0 0 0 2px ${colors.focus}` },
    backgroundColor: {
      default: 'transparent',
      [media.hover]: { default: 'transparent', ':is(a):hover': colors.hover },
      ':is(a):active': colors.press,
      // the agent open beside the list, on a desktop
      [media.desktop]: {
        default: 'transparent',
        ':is(a):hover': colors.hover,
        ':is(a):active': colors.press,
        ':is([aria-current=true])': colors.accentSoft,
      },
    },
    transitionProperty: 'background-color',
    transitionDuration: { default: duration.quick, ':active': '0s' },
    // the hairline to the next row, starting where the text does
    '::after': {
      content: '""',
      position: 'absolute',
      bottom: 0,
      right: 0,
      left: {
        default: `calc(${space.xl} + ${size.avatar} + ${space.lg})`,
        [media.desktop]: `calc(14px + ${size.avatar} + ${space.lg})`,
      },
      height: 1,
      backgroundColor: colors.separator,
      transform: 'scaleY(0.5)',
      transformOrigin: '0 100%',
      // none at the group's edge, nor on either side of the open agent's highlight
      display: {
        default: 'block',
        ':is(li:last-child > *)': 'none',
        [media.desktop]: {
          default: 'block',
          ':is(li:last-child > *)': 'none',
          ':is([aria-current=true])': 'none',
          ':is(li:has(+ li > [aria-current=true]) > *)': 'none',
        },
      },
    },
  },
  body: { display: 'grid', gap: 2, minWidth: 0 },
  head: { display: 'flex', alignItems: 'center', gap: space.md, minWidth: 0 },
  name: {
    flexGrow: 1,
    minWidth: 0,
    fontSize: type.headline,
    fontWeight: 600,
    lineHeight: 1.3,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  status: { flexShrink: 0 },
  line: {
    fontSize: type.subhead,
    lineHeight: 1.33,
    color: colors.muted,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  warn: { color: colors.warn },
  bad: { color: colors.bad },
  chips: { display: 'flex', flexWrap: 'wrap', gap: `${space.sm} ${space.lg}`, marginTop: 5, minWidth: 0 },
  chevron: {
    alignSelf: 'center',
    color: colors.faint,
    fontSize: type.subhead,
    marginInlineEnd: -4,
    display: { default: 'block', [media.desktop]: 'none' },
  },
  chip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    minWidth: 0,
    fontSize: type.footnote,
    lineHeight: 1.3,
    color: colors.muted,
    whiteSpace: 'nowrap',
  },
  // the kit's Status, its dot beside the first line when the words wrap
  summary: {
    display: 'flex',
    alignItems: 'baseline',
    gap: 6,
    fontFamily: font.sans,
    fontSize: type.subhead,
    lineHeight: 1.35,
    color: colors.muted,
  },
  summaryDot: { width: 8, height: 8, borderRadius: radius.pill, flexShrink: 0, alignSelf: 'flex-start', marginTop: '0.4em' },
  ok: { backgroundColor: colors.ok },
  warnDot: { backgroundColor: colors.warn },
  badDot: { backgroundColor: colors.bad },
  steps: { display: 'inline-grid', gridTemplateColumns: 'repeat(5, 14px)', gap: 3, flexShrink: 0 },
  step: { height: 5, borderRadius: radius.pill, backgroundColor: colors.idleSoft },
  stepDone: { backgroundColor: colors.info },
  stepNow: { backgroundImage: `linear-gradient(90deg, ${colors.info} 50%, ${colors.idleSoft} 50%)` },
  panel: {
    display: 'grid',
    gap: space.xxl,
    paddingBlock: { default: 0, [media.desktop]: `${space.xxl} ${space.xxxl}` },
    paddingInline: { default: 0, [media.desktop]: space.xxxl },
    borderRadius: radius.lg,
    backgroundColor: { default: 'transparent', [media.desktop]: colors.sunk },
    fontFamily: font.sans,
    minWidth: 0,
  },
  panelHead: { display: 'flex', flexWrap: { default: 'wrap', [media.desktop]: 'nowrap' }, alignItems: 'center', gap: '14px' },
  panelWho: { display: 'grid', gap: 2, flexGrow: 1, minWidth: 0 },
  panelName: {
    fontSize: type.title,
    fontWeight: 700,
    lineHeight: 1.2,
    color: colors.fg,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  // two equal buttons under the name on a phone, at the end of the head on a desktop
  panelActions: {
    display: 'grid',
    gridAutoFlow: 'column',
    gridAutoColumns: { default: 'minmax(0, 1fr)', [media.desktop]: 'auto' },
    gap: space.md,
    width: { default: '100%', [media.desktop]: 'auto' },
  },
});

/** One agent in the Agents list: its mark, its name with its status at the end, what it does in a line, its companions
 * as chips. `selected`: open beside the list on a desktop. `chevron`: a phone opens its page. */
export function AgentListRow({
  mark,
  name,
  status,
  line,
  tone,
  chips,
  selected,
  render,
}: {
  mark: ReactNode;
  name: string;
  status: ReactNode;
  line: ReactNode;
  tone?: 'warn' | 'bad';
  chips?: ReactNode;
  selected?: boolean;
  /** What a tap does (a link, from ./targets); none: the row only shows. */
  render?: ReactElement<Record<string, unknown>>;
}) {
  const body = (
    <>
      {mark}
      <span {...stylex.props(styles.body)}>
        <span {...stylex.props(styles.head)}>
          <span {...stylex.props(styles.name)}>{name}</span>
          <span {...stylex.props(styles.status)}>{status}</span>
        </span>
        <span {...stylex.props(styles.line, tone && styles[tone])}>{line}</span>
        {chips && <span {...stylex.props(styles.chips)}>{chips}</span>}
      </span>
      {render && <Icon name="forward" aria-hidden {...stylex.props(styles.chevron)} />}
    </>
  );
  const look = { ...stylex.props(styles.row), 'aria-current': selected ? true : undefined, children: body };
  return <li {...stylex.props(styles.item)}>{render ? cloneElement(render, look) : <div {...look} />}</li>;
}

/** A companion under its agent's row: its app's tile, its name, and what it needs of you in words when it does. */
export function CompanionChip({ app, name, note, tone }: { app: string; name: string; note?: string; tone?: 'warn' | 'bad' }) {
  return (
    <span {...stylex.props(styles.chip)}>
      <AppTile app={app} size="chip" />
      {name}
      {note && <span {...stylex.props(tone && styles[tone])}>{`· ${note}`}</span>}
    </span>
  );
}

/** The page's summary under its title: a status that wraps on a narrow phone instead of running off it. */
export function AgentsSummary({ tone, children }: { tone: 'ok' | 'warn' | 'bad'; children: string }) {
  const dot = { ok: styles.ok, warn: styles.warnDot, bad: styles.badDot }[tone];
  return (
    <span {...stylex.props(styles.summary)}>
      <i aria-hidden {...stylex.props(styles.summaryDot, dot)} />
      <span>{children}</span>
    </span>
  );
}

/** A run's five steps as a small bar: the done ones filled, the one it is on half filled. */
export function StepBar({ at, of }: { at: number; of: number }) {
  return (
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- five drawn segments, read as one picture
    <span role="img" aria-label={`Step ${Math.min(at + 1, of)} of ${of}`} {...stylex.props(styles.steps)}>
      {Array.from({ length: of }, (_, i) => (
        <span key={i} {...stylex.props(styles.step, i < at && styles.stepDone, i === at && styles.stepNow)} />
      ))}
    </span>
  );
}

/** The open agent beside the list (a page of its own on a phone): its mark and name with its status, its two actions,
 * then its groups. */
export function AgentDetail({
  mark,
  name,
  status,
  actions,
  children,
}: {
  mark: ReactNode;
  name: string;
  status: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section aria-label={name} {...stylex.props(styles.panel)}>
      <div {...stylex.props(styles.panelHead)}>
        {mark}
        <div {...stylex.props(styles.panelWho)}>
          <span {...stylex.props(styles.panelName)}>{name}</span>
          {status}
        </div>
        {actions && <div {...stylex.props(styles.panelActions)}>{actions}</div>}
      </div>
      {children}
    </section>
  );
}
