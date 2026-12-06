import * as stylex from '@stylexjs/stylex';
import { Count, Icon, Meter, Status } from 'liquid-glass-ui-sdk';
import { colors, duration, font, media, radius, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { AgentMark, AppTile } from './marks';

// Every agent at a glance on a desktop: a strip of the fleet's counts, then a card per agent with what it is doing,
// its live counts and its companions attached under it, each a link to its page. Calm: grey until a number means
// something, colour only on a state.

type StateTone = 'ok' | 'warn' | 'bad' | 'info' | 'idle';

const styles = stylex.create({
  strip: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
    gap: space.lg,
    margin: 0,
    padding: 0,
    listStyle: 'none',
  },
  cell: { display: 'grid', minWidth: 0 },
  tile: {
    display: 'grid',
    alignContent: 'start',
    gap: space.xs,
    minWidth: 0,
    paddingBlock: space.lg,
    paddingInline: space.xl,
    borderRadius: radius.md,
    backgroundColor: colors.panel,
    boxShadow: colors.shadow,
    color: colors.fg,
    fontFamily: font.sans,
    textDecoration: 'none',
    outline: 'none',
    transitionProperty: 'background-color',
    transitionDuration: duration.quick,
  },
  pressable: {
    cursor: 'pointer',
    backgroundColor: { default: colors.panel, [media.hover]: { default: colors.panel, ':hover': colors.raised } },
    boxShadow: { default: colors.shadow, ':focus-visible': `inset 0 0 0 2px ${colors.focus}` },
  },
  tileHead: { display: 'flex', alignItems: 'center', gap: space.sm, minWidth: 0 },
  tileLabel: {
    fontSize: type.subhead,
    color: colors.muted,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  dot: { flexShrink: 0, width: 8, height: 8, borderRadius: radius.pill, backgroundColor: colors.line2 },
  value: {
    fontFamily: font.display,
    fontSize: 28,
    lineHeight: 1.1,
    fontWeight: 700,
    fontVariantNumeric: 'tabular-nums',
    letterSpacing: '-0.01em',
  },
  zero: { color: colors.faint, fontWeight: 600 },
  tileDetail: {
    fontSize: type.footnote,
    color: colors.muted,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  grid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fill, minmax(340px, 1fr))',
    gap: space.xl,
    alignItems: 'stretch',
  },
  card: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    borderRadius: radius.md,
    backgroundColor: colors.panel,
    boxShadow: colors.shadow,
    color: colors.fg,
    fontFamily: font.sans,
    overflow: 'hidden',
  },
  head: {
    display: 'grid',
    gridTemplateColumns: 'auto minmax(0, 1fr) auto',
    alignItems: 'center',
    columnGap: space.lg,
    paddingTop: space.xl,
    paddingBottom: space.lg,
    paddingInline: space.xl,
    color: 'inherit',
    textDecoration: 'none',
    outline: 'none',
    backgroundColor: { default: 'transparent', [media.hover]: { default: 'transparent', ':hover': colors.hover } },
    boxShadow: { default: 'none', ':focus-visible': `inset 0 0 0 2px ${colors.focus}` },
    transitionProperty: 'background-color',
    transitionDuration: duration.quick,
  },
  who: { display: 'grid', gap: 2, minWidth: 0 },
  name: {
    fontFamily: font.display,
    fontSize: type.section,
    fontWeight: 650,
    lineHeight: 1.25,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  since: {
    fontSize: type.footnote,
    color: colors.muted,
    fontVariantNumeric: 'tabular-nums',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  state: { fontSize: type.subhead, whiteSpace: 'nowrap' },
  body: { display: 'grid', gap: space.lg, paddingInline: space.xl, paddingBottom: space.xl },
  line: { margin: 0, fontSize: type.body, lineHeight: 1.35, color: colors.fg, overflowWrap: 'anywhere' },
  quiet: { color: colors.muted },
  // the counts on one tinted shelf, split by hairlines
  stats: {
    display: 'grid',
    gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
    margin: 0,
    paddingBlock: space.md,
    paddingInline: space.xs,
    borderRadius: radius.sm,
    backgroundColor: colors.idleSoft,
  },
  stat: {
    display: 'flex',
    flexDirection: 'column-reverse',
    gap: 2,
    minWidth: 0,
    margin: 0,
    paddingInline: space.sm,
    borderInlineStartWidth: { default: 1, ':first-child': 0 },
    borderInlineStartStyle: 'solid',
    borderInlineStartColor: colors.separator,
  },
  statValue: {
    margin: 0,
    fontFamily: font.display,
    fontSize: type.title,
    fontWeight: 650,
    lineHeight: 1.15,
    fontVariantNumeric: 'tabular-nums',
  },
  statLabel: {
    fontSize: type.footnote,
    color: colors.muted,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  notes: { display: 'grid', gap: space.sm },
  note: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space.sm,
    margin: 0,
    paddingBlock: space.sm,
    paddingInline: space.md,
    borderRadius: radius.sm,
    fontSize: type.footnote,
    lineHeight: 1.35,
  },
  noteWarn: { backgroundColor: colors.warnSoft, color: colors.warn },
  noteBad: { backgroundColor: colors.badSoft, color: colors.bad },
  noteIcon: { flexShrink: 0, display: 'inline-flex', paddingTop: 1 },
  foot: {
    display: 'grid',
    marginTop: 'auto',
    marginBlockEnd: 0,
    padding: 0,
    listStyle: 'none',
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
  },
  companion: {
    display: 'grid',
    gridTemplateColumns: 'auto auto minmax(0, 1fr) auto',
    alignItems: 'center',
    columnGap: space.md,
    minHeight: 44,
    paddingBlock: space.sm,
    paddingInline: space.xl,
    color: 'inherit',
    textDecoration: 'none',
    outline: 'none',
    backgroundColor: { default: 'transparent', [media.hover]: { default: 'transparent', ':hover': colors.hover } },
    boxShadow: { default: 'none', ':focus-visible': `inset 0 0 0 2px ${colors.focus}` },
    transitionProperty: 'background-color',
    transitionDuration: duration.quick,
  },
  // the thread from the agent down to its companion: a hairline corner
  joint: {
    alignSelf: 'start',
    width: 10,
    height: 14,
    marginTop: 2,
    borderInlineStartWidth: 1.5,
    borderBlockEndWidth: 1.5,
    borderInlineStartStyle: 'solid',
    borderBlockEndStyle: 'solid',
    borderColor: colors.line2,
    borderEndStartRadius: 5,
  },
  companionName: { display: 'grid', minWidth: 0 },
  companionTitle: {
    fontSize: type.body,
    fontWeight: 500,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  companionDetail: {
    fontSize: type.footnote,
    color: colors.muted,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  none: {
    marginTop: 'auto',
    paddingBlock: space.lg,
    paddingInline: space.xl,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    fontSize: type.footnote,
    color: colors.faint,
  },
});

const TONE = stylex.create({
  ok: { color: colors.ok },
  warn: { color: colors.warn },
  bad: { color: colors.bad },
  info: { color: colors.info },
  idle: { color: colors.muted },
});

const DOT = stylex.create({
  ok: { backgroundColor: colors.ok },
  warn: { backgroundColor: colors.warn },
  bad: { backgroundColor: colors.bad },
  info: { backgroundColor: colors.info },
  idle: { backgroundColor: colors.line2 },
});

export interface GlanceTile {
  label: string;
  value: number;
  /** "of 3 agents", "resumes 2:05 PM" */
  detail?: string;
  /** Its dot and number's tone when the value isn't 0. */
  tone?: StateTone;
  to?: string;
}

/** The fleet's counts in a row of tiles, each a link to where they are when it has one. */
export function GlanceStrip({ label, tiles }: { label: string; tiles: GlanceTile[] }) {
  return (
    <ul aria-label={label} {...stylex.props(styles.strip)}>
      {tiles.map((t) => {
        const on = t.value > 0 && t.tone;
        const inner = (
          <>
            <span {...stylex.props(styles.tileHead)}>
              <i aria-hidden {...stylex.props(styles.dot, on ? DOT[t.tone ?? 'idle'] : null)} />
              <span {...stylex.props(styles.tileLabel)}>{t.label}</span>
            </span>
            <span
              {...stylex.props(
                styles.value,
                t.value === 0 && styles.zero,
                on && (t.tone === 'info' || t.tone === 'warn' || t.tone === 'bad') ? TONE[t.tone] : null,
              )}
            >
              {t.value}
            </span>
            {t.detail && <span {...stylex.props(styles.tileDetail)}>{t.detail}</span>}
          </>
        );
        return (
          <li key={t.label} {...stylex.props(styles.cell)}>
            {t.to ? (
              <Link to={t.to} {...stylex.props(styles.tile, styles.pressable)}>
                {inner}
              </Link>
            ) : (
              <span {...stylex.props(styles.tile)}>{inner}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** The agents' cards side by side, as many to a row as fit. */
export function AgentGrid({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section aria-label={label} {...stylex.props(styles.grid)}>
      {children}
    </section>
  );
}

interface GlanceCompanion {
  name: string;
  title: string;
  app: string;
  /** Its chat apps, named. */
  detail: string;
  live: boolean;
  /** What waits on you there. */
  waiting: number;
  to: string;
}

interface GlanceStat {
  label: string;
  value: number;
  tone?: 'info' | 'warn' | 'bad';
}

/** One agent: its mark and name over where it stands, what it is doing, its counts, a pause or a meter, and its
 * companions joined under it. Each part opens its page. */
export function AgentGlanceCard({
  name,
  host,
  to,
  state,
  since,
  line,
  quiet,
  stats,
  notes,
  meter,
  companions,
  noCompanions,
}: {
  name: string;
  host?: boolean;
  to: string;
  state: { label: string; tone: StateTone; live?: boolean };
  since?: string;
  line: string;
  /** The line says nothing is happening, or that its chats aren't yours to see. */
  quiet?: boolean;
  stats?: GlanceStat[];
  notes?: { tone: 'warn' | 'bad'; text: string }[];
  meter?: { value: number; label: string };
  companions: GlanceCompanion[];
  /** Said where its companions would be when it has none. */
  noCompanions: string;
}) {
  return (
    <article aria-label={name} {...stylex.props(styles.card)}>
      <Link to={to} {...stylex.props(styles.head)}>
        <AgentMark name={name} host={host} />
        <span {...stylex.props(styles.who)}>
          <span {...stylex.props(styles.name)}>{name}</span>
          {since && <span {...stylex.props(styles.since)}>{since}</span>}
        </span>
        <span {...stylex.props(styles.state)}>
          <Status tone={state.tone} toned={state.tone !== 'ok'} live={state.live}>
            {state.label}
          </Status>
        </span>
      </Link>
      <div {...stylex.props(styles.body)}>
        {line && <p {...stylex.props(styles.line, quiet && styles.quiet)}>{line}</p>}
        {stats && (
          <dl {...stylex.props(styles.stats)}>
            {stats.map((s) => (
              <div key={s.label} {...stylex.props(styles.stat)}>
                <dt {...stylex.props(styles.statLabel)}>{s.label}</dt>
                <dd {...stylex.props(styles.statValue, s.value === 0 ? styles.zero : s.tone ? TONE[s.tone] : null)}>{s.value}</dd>
              </div>
            ))}
          </dl>
        )}
        {notes && notes.length > 0 && (
          <div {...stylex.props(styles.notes)}>
            {notes.map((n) => (
              <p key={n.text} {...stylex.props(styles.note, n.tone === 'bad' ? styles.noteBad : styles.noteWarn)}>
                <span {...stylex.props(styles.noteIcon)}>
                  <Icon name={n.tone === 'bad' ? 'alert' : 'clock'} />
                </span>
                {n.text}
              </p>
            ))}
          </div>
        )}
        {meter && <Meter value={Math.round(meter.value)} label={meter.label} />}
      </div>
      {companions.length > 0 ? (
        <ul aria-label={`${name}’s companions`} {...stylex.props(styles.foot)}>
          {companions.map((c) => (
            <li key={c.name}>
              <Link to={c.to} {...stylex.props(styles.companion)}>
                <span aria-hidden {...stylex.props(styles.joint)} />
                <AppTile app={c.app} />
                <span {...stylex.props(styles.companionName)}>
                  <span {...stylex.props(styles.companionTitle)}>{c.title}</span>
                  <span {...stylex.props(styles.companionDetail)}>{c.detail}</span>
                </span>
                {c.waiting > 0 ? (
                  <Count n={c.waiting} capsule label={`${c.waiting} waiting on you`} />
                ) : (
                  <Status tone={c.live ? 'ok' : 'bad'}>{c.live ? 'Live' : 'Offline'}</Status>
                )}
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <p {...stylex.props(styles.none)}>{noCompanions}</p>
      )}
    </article>
  );
}
