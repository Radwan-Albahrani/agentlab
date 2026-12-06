import * as stylex from '@stylexjs/stylex';
import { Count, Status } from 'liquid-glass-ui-sdk';
import { colors, duration, font, media, radius, size, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import { Fragment, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { FleetEntry } from '../lib/fleet';
import { AgentMark, AppTile } from './marks';

// Every agent as one line of a list, Linear's way: its name, why it needs you or what it is doing, its state and when
// it last moved, in columns that line up down the page on a desktop; on a phone the same parts stack under the name.
// Its companions sit right under it, indented on a thread. Type and alignment carry it: one panel per group, colour
// only where something needs you.

const desk = media.desktop;

const styles = stylex.create({
  group: { display: 'grid', gap: space.md, minWidth: 0 },
  head: {
    display: 'flex',
    alignItems: 'baseline',
    gap: space.md,
    margin: 0,
    paddingInline: { default: space.xl, [desk]: space.xs },
    fontFamily: font.sans,
    fontSize: type.groupHeader,
    fontWeight: 600,
    letterSpacing: '0.02em',
    textTransform: 'uppercase',
    color: colors.muted,
  },
  headCount: { fontVariantNumeric: 'tabular-nums', color: colors.faint },
  list: {
    display: 'grid',
    margin: 0,
    padding: 0,
    listStyle: 'none',
    borderRadius: radius.md,
    backgroundColor: colors.panel,
    boxShadow: colors.shadow,
    overflow: 'hidden',
  },
  item: {
    position: 'relative',
    display: 'grid',
    minWidth: 0,
    // the hairline between agents, from where the text starts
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
  row: {
    position: 'relative',
    display: 'grid',
    gridTemplateColumns: {
      default: '30px minmax(0, 1fr) auto',
      [desk]: '24px minmax(7rem, 12rem) minmax(0, 1fr) 9rem 6.5rem',
    },
    gridTemplateAreas: {
      default: '"mark name since" "mark state state" "mark main main"',
      [desk]: '"mark name main state since"',
    },
    alignItems: { default: 'center', [desk]: 'start' },
    columnGap: { default: space.lg, [desk]: space.xl },
    rowGap: 2,
    paddingBlock: { default: space.lg, [desk]: space.md },
    paddingInline: space.xl,
    color: colors.fg,
    fontFamily: font.sans,
    minWidth: 0,
    backgroundColor: {
      default: 'transparent',
      [media.hover]: { default: 'transparent', ':has(> a:hover)': colors.hover },
    },
    transitionProperty: 'background-color',
    transitionDuration: duration.quick,
    // the name's link covers the row, so the row shows its focus
    boxShadow: { default: 'none', ':has(> a:focus-visible)': `inset 0 0 0 2px ${colors.focus}` },
  },
  mark: { gridArea: 'mark', alignSelf: 'start', display: 'flex', paddingTop: { default: 2, [desk]: 0 } },
  // the whole row opens the agent: its name's link stretches over it, the links inside sit above
  name: {
    gridArea: 'name',
    minWidth: 0,
    fontSize: type.body,
    fontWeight: 600,
    lineHeight: { default: 1.3, [desk]: '24px' },
    color: 'inherit',
    textDecoration: 'none',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    outline: 'none',
    '::after': { content: '""', position: 'absolute', inset: 0, borderRadius: 'inherit' },
  },
  main: {
    gridArea: 'main',
    display: 'grid',
    gap: 2,
    minWidth: 0,
    fontSize: type.subhead,
    lineHeight: { default: 1.35, [desk]: '24px' },
    color: colors.muted,
  },
  line: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  wrap: { whiteSpace: 'normal', overflowWrap: 'anywhere' },
  wrapPhone: { whiteSpace: { default: 'normal', [desk]: 'nowrap' } },
  warn: { color: colors.warn, fontWeight: 500 },
  bad: { color: colors.bad, fontWeight: 500 },
  // a run on the board: its issue and the step it is on, each a link above the row's own
  run: {
    position: 'relative',
    zIndex: 1,
    display: 'flex',
    gap: space.sm,
    minWidth: 0,
    color: colors.fg,
    textDecoration: { default: 'none', ':hover': 'underline' },
    textDecorationColor: colors.line2,
    textUnderlineOffset: 3,
    outline: 'none',
    borderRadius: radius.xs,
    boxShadow: { default: 'none', ':focus-visible': `0 0 0 2px ${colors.focus}` },
  },
  runTitle: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  // a phone has no room for the step: the dot says whether it waits on you
  runStep: { display: { default: 'none', [desk]: 'inline' }, flexShrink: 0, color: colors.muted },
  runDot: {
    display: { default: 'block', [desk]: 'none' },
    flexShrink: 0,
    alignSelf: 'center',
    width: 6,
    height: 6,
    borderRadius: 999,
    backgroundColor: colors.info,
  },
  runDotWaiting: { backgroundColor: colors.warn },
  state: {
    gridArea: 'state',
    display: 'flex',
    alignItems: 'center',
    minWidth: 0,
    fontSize: type.subhead,
    lineHeight: { default: 1.35, [desk]: '24px' },
    whiteSpace: 'nowrap',
  },
  since: {
    gridArea: 'since',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: space.md,
    fontSize: type.footnote,
    lineHeight: { default: 1.3, [desk]: '24px' },
    color: colors.faint,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  },
  action: {
    position: 'relative',
    zIndex: 1,
    paddingBlock: 2,
    paddingInline: space.md,
    borderRadius: radius.pill,
    backgroundColor: colors.accentSoft,
    color: colors.accent,
    fontSize: type.footnote,
    fontWeight: 600,
    textDecoration: 'none',
    outline: 'none',
    boxShadow: { default: 'none', ':focus-visible': `0 0 0 2px ${colors.focus}` },
  },
  subs: {
    display: 'grid',
    margin: 0,
    marginTop: { default: -6, [desk]: -4 },
    paddingBottom: space.sm,
    listStyle: 'none',
    paddingInline: 0,
  },
  sub: {
    display: 'grid',
    gridTemplateColumns: {
      default: '30px minmax(0, 1fr) auto',
      [desk]: '24px minmax(7rem, 12rem) minmax(0, 1fr) 9rem 6.5rem',
    },
    gridTemplateAreas: { default: '"mark name state"', [desk]: '"mark name main state since"' },
    alignItems: 'center',
    columnGap: { default: space.lg, [desk]: space.xl },
    minHeight: { default: 40, [desk]: 30 },
    paddingInline: space.xl,
    color: colors.fg,
    fontFamily: font.sans,
    textDecoration: 'none',
    outline: 'none',
    backgroundColor: { default: 'transparent', [media.hover]: { default: 'transparent', ':hover': colors.hover } },
    boxShadow: { default: 'none', ':focus-visible': `inset 0 0 0 2px ${colors.focus}` },
    transitionProperty: 'background-color',
    transitionDuration: duration.quick,
  },
  // the thread from the agent down to its companion
  joint: {
    gridArea: 'mark',
    justifySelf: 'end',
    alignSelf: 'start',
    width: 10,
    height: { default: 14, [desk]: 11 },
    borderInlineStartWidth: 1.5,
    borderBlockEndWidth: 1.5,
    borderInlineStartStyle: 'solid',
    borderBlockEndStyle: 'solid',
    borderColor: colors.line2,
    borderEndStartRadius: 5,
  },
  subName: {
    gridArea: 'name',
    display: 'flex',
    alignItems: 'center',
    gap: space.md,
    minWidth: 0,
    fontSize: type.subhead,
    fontWeight: 500,
  },
  subMain: {
    gridArea: 'main',
    display: { default: 'none', [desk]: 'block' },
    minWidth: 0,
    fontSize: type.subhead,
    color: colors.muted,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  subState: { gridArea: 'state', display: 'flex', alignItems: 'center', fontSize: type.subhead, whiteSpace: 'nowrap' },
  // the healthy, idle rest: one quiet line of names
  quietBlock: { display: 'grid', gap: 0, marginTop: { default: -10, [desk]: -12 } },
  quiet: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space.xs,
    rowGap: space.xs,
    margin: 0,
    paddingInline: { default: space.md, [desk]: 0 },
    fontFamily: font.sans,
    fontSize: type.subhead,
    color: colors.muted,
  },
  quietLabel: { minWidth: { default: null, [desk]: '4.5rem' }, paddingInline: space.md, fontWeight: 600, color: colors.muted },
  chip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.sm,
    minHeight: size.touch,
    paddingInline: space.md,
    borderRadius: radius.sm,
    color: colors.fg,
    textDecoration: 'none',
    outline: 'none',
    backgroundColor: { default: 'transparent', [media.hover]: { default: 'transparent', ':hover': colors.hover } },
    boxShadow: { default: 'none', ':focus-visible': `inset 0 0 0 2px ${colors.focus}` },
  },
  chipMore: { color: colors.faint, fontVariantNumeric: 'tabular-nums' },
});

/** A run on the issue board, as a row shows it. */
export interface FleetRun {
  key: string;
  title: string;
  step: string;
  waiting: boolean;
  to: string;
}

/** A group of agents under its heading, on one panel. */
export function FleetGroup({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  return (
    <section aria-label={title} {...stylex.props(styles.group)}>
      <h2 {...stylex.props(styles.head)}>
        {title}
        {count !== undefined && <span {...stylex.props(styles.headCount)}>{count}</span>}
      </h2>
      <ul {...stylex.props(styles.list)}>{children}</ul>
    </section>
  );
}

function ActionLink({ label, href }: { label: string; href: string }) {
  return (
    <a href={href} {...(/^https?:/.test(href) ? { target: '_blank', rel: 'noreferrer' } : {})} {...stylex.props(styles.action)}>
      {label}
    </a>
  );
}

/** One agent: its name opening its page, why it needs you, its runs and counts, its state and when it last moved,
 * and its companions under it. `action`: a link of its own at the end (the host agent's chat). */
export function FleetRow({
  entry: e,
  runs = [],
  action,
}: {
  entry: FleetEntry;
  runs?: FleetRun[];
  action?: { label: string; href: string };
}) {
  const said = [e.title, e.state.label, e.reason?.text].filter(Boolean).join(' · ');
  return (
    <li {...stylex.props(styles.item)}>
      <div {...stylex.props(styles.row)}>
        <span {...stylex.props(styles.mark)}>
          <AgentMark name={e.name} host={e.host} size="small" />
        </span>
        <Link to={e.to} aria-label={said} {...stylex.props(styles.name)}>
          {e.title}
        </Link>
        <span {...stylex.props(styles.main)}>
          {e.reason && (
            <span {...stylex.props(styles.line, styles.wrap, e.reason.tone === 'bad' ? styles.bad : styles.warn)}>
              {e.reason.text}
            </span>
          )}
          {runs.map((r) => (
            <Link key={r.key} to={r.to} aria-label={`${r.title} · ${r.step}`} {...stylex.props(styles.run)}>
              <i aria-hidden {...stylex.props(styles.runDot, r.waiting && styles.runDotWaiting)} />
              <span {...stylex.props(styles.runTitle)}>{r.title}</span>
              <span {...stylex.props(styles.runStep)}>{r.step}</span>
            </Link>
          ))}
          {e.detail && <span {...stylex.props(styles.line, styles.wrapPhone)}>{e.detail}</span>}
        </span>
        <span {...stylex.props(styles.state)}>
          <Status tone={e.state.tone} toned={e.state.tone === 'warn' || e.state.tone === 'bad'} live={e.state.live}>
            {e.state.label}
          </Status>
        </span>
        <span {...stylex.props(styles.since)}>
          {e.since && <span>{e.since}</span>}
          {action && <ActionLink {...action} />}
        </span>
      </div>
      {e.companions.length > 0 && (
        <ul aria-label={`${e.title}’s companions`} {...stylex.props(styles.subs)}>
          {e.companions.map((c) => (
            <li key={c.name}>
              <Link to={c.to} {...stylex.props(styles.sub)}>
                <span aria-hidden {...stylex.props(styles.joint)} />
                <span {...stylex.props(styles.subName)}>
                  <AppTile app={c.app} />
                  <span {...stylex.props(styles.line)}>{c.title}</span>
                </span>
                <span {...stylex.props(styles.subMain)}>{c.apps}</span>
                <span {...stylex.props(styles.subState)}>
                  {c.waiting > 0 ? (
                    <Count n={c.waiting} capsule label={`${c.waiting} waiting on you`} />
                  ) : (
                    <Status tone={c.live ? 'ok' : 'bad'} toned={!c.live}>
                      {c.live ? 'Live' : 'Offline'}
                    </Status>
                  )}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

/** The healthy, idle agents, a quiet line each kind: each name opens its page, its companions named after it. */
export function FleetQuiet({
  lines,
  actionOf,
}: {
  lines: { title: string; entries: FleetEntry[] }[];
  /** A link of an agent's own after its name (the host agent's chat). */
  actionOf?: (e: FleetEntry) => { label: string; href: string } | undefined;
}) {
  return (
    <div {...stylex.props(styles.quietBlock)}>
      {lines.map((l) => (
        <section key={l.title} aria-label={l.title}>
          <p {...stylex.props(styles.quiet)}>
            <span {...stylex.props(styles.quietLabel)}>{l.title}</span>
            {l.entries.map((e) => {
              const action = actionOf?.(e);
              return (
                <Fragment key={e.name}>
                  <Link to={e.to} {...stylex.props(styles.chip)}>
                    <AgentMark name={e.name} host={e.host} size="tiny" />
                    <span>{e.title}</span>
                    {e.companions.length > 0 && (
                      <span {...stylex.props(styles.chipMore)}>{`+ ${e.companions.map((c) => c.title).join(', ')}`}</span>
                    )}
                    {e.since && <span {...stylex.props(styles.chipMore)}>{e.since}</span>}
                  </Link>
                  {action && <ActionLink {...action} />}
                </Fragment>
              );
            })}
          </p>
        </section>
      ))}
    </div>
  );
}
