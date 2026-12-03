import * as stylex from '@stylexjs/stylex';
import { Link } from 'react-router';
import type { NowAgent } from '../api/types';
import { hueTheme, isHostAgent } from '../theme/hues';
import { agent, colors, font, media, radius, space, text } from '../theme/tokens.stylex';
import { agentState } from '../lib/agentState';
import { Icon } from '../ui/Icon';
import { StateLine } from '../ui/StateLine';
import { Blink } from '../ui/motion';
import { HOST_AGENT } from './menu';

const styles = stylex.create({
  list: {
    display: 'grid',
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    borderRadius: radius.xl,
    backgroundColor: colors.panel,
    overflow: 'hidden',
  },
  row: {
    display: 'grid',
    gridTemplateColumns: { default: 'minmax(140px, 1fr) repeat(3, minmax(0, 130px)) auto', [media.phone]: '1fr 1fr' },
    alignItems: 'center',
    columnGap: space.xl,
    rowGap: space.md,
    paddingBlock: space.lg,
    paddingInline: space.xxl,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.line,
    marginBlockStart: -1,
  },
  // its own line on the smallest phones, where "Waiting on someone" would run into the count beside it
  who: { display: 'grid', gap: space.xxs, minWidth: 0, gridColumn: { default: 'auto', [media.tiny]: '1 / -1' } },
  name: { display: 'flex', alignItems: 'center', gap: space.md, fontWeight: 500, minWidth: 0 },
  swatch: { width: 10, height: 10, flexShrink: 0, borderRadius: radius.xs, backgroundColor: agent.hue },
  nameLink: { color: { default: colors.fg, ':hover': colors.accent } },
  count: { display: 'grid', gap: 1 },
  num: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xs,
    fontFamily: font.mono,
    fontSize: text.lg,
    fontVariantNumeric: 'tabular-nums',
    color: colors.faint,
  },
  label: { fontSize: text.xs, color: colors.faint },
  live: { color: colors.info },
  asks: { color: colors.warn },
  bad: { color: colors.bad },
  open: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xs,
    fontSize: text.sm,
    color: { default: colors.muted, ':hover': colors.fg },
    justifySelf: { default: 'end', [media.phone]: 'start' },
  },
});

function Count({ n, label, tone }: { n: number; label: string; tone?: 'live' | 'asks' | 'bad' }) {
  return (
    <div {...stylex.props(styles.count)}>
      <span
        {...stylex.props(
          styles.num,
          n > 0 && tone === 'live' && styles.live,
          n > 0 && tone === 'asks' && styles.asks,
          n > 0 && tone === 'bad' && styles.bad,
        )}
      >
        {n > 0 && tone === 'live' && <Blink />}
        {n}
      </span>
      <span {...stylex.props(styles.label)}>{label}</span>
    </div>
  );
}

/** How busy one agent is, in counts only: never what its chats are about. */
export function AgentNow({ a, linked = true }: { a: NowAgent; linked?: boolean }) {
  return (
    <div {...stylex.props(hueTheme(a.name), styles.row)} data-agent={a.name}>
      <div {...stylex.props(styles.who)}>
        <div {...stylex.props(styles.name)}>
          <i {...stylex.props(styles.swatch)} />
          {linked ? (
            <Link to={`/agents/${a.name}`} {...stylex.props(styles.nameLink)}>
              {isHostAgent(a.name) ? HOST_AGENT : a.name}
            </Link>
          ) : (
            <span>{isHostAgent(a.name) ? HOST_AGENT : a.name}</span>
          )}
        </div>
        <StateLine state={agentState(a).state} />
      </div>
      <Count n={a.running + a.background} label="working" tone="live" />
      <Count n={a.waiting} label="need you" tone="asks" />
      <Count
        n={a.done + a.failed}
        label={a.failed ? `done · ${a.failed} failed` : 'done · last 6 h'}
        tone={a.failed ? 'bad' : undefined}
      />
      <a href={a.chat} target="_blank" rel="noopener" {...stylex.props(styles.open)}>
        Open chat <Icon name="ext" size={14} />
      </a>
    </div>
  );
}

export function NowBoard({ agents, linked = true }: { agents: NowAgent[]; linked?: boolean }) {
  return (
    <div {...stylex.props(styles.list)}>
      {agents.map((a) => (
        <AgentNow key={a.name} a={a} linked={linked} />
      ))}
    </div>
  );
}
