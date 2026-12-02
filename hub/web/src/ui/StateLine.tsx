import * as stylex from '@stylexjs/stylex';
import { AGENT_STATES, QUIET_S, type AgentState } from '../lib/agentState';
import { duration } from '../lib/format';
import { colors, font, space, text } from '../theme/tokens.stylex';
import { Icon } from './Icon';
import { Blink } from './motion';

const styles = stylex.create({
  line: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space.xs,
    rowGap: space.xxxs,
    fontSize: text.sm,
    color: colors.muted,
    minWidth: 0,
  },
  word: { display: 'inline-flex', alignItems: 'center', gap: space.xs, fontWeight: 600, whiteSpace: 'nowrap' },
  info: { color: colors.info },
  warn: { color: colors.warn },
  idle: { color: colors.muted },
  ok: { color: colors.ok },
  bad: { color: colors.bad },
  step: { overflowWrap: 'anywhere', minWidth: 0 },
  time: { fontFamily: font.mono, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
  quiet: { color: colors.warn, whiteSpace: 'nowrap' },
});

/** Where an agent's work stands, the same everywhere: its state in words (with an icon, never colour alone), the step
 * it is on, how long it has been at it (`since`) and, working with no new step (`moved`) for QUIET_S, "no update for …". */
export function StateLine({
  state,
  step,
  since,
  moved,
  now = 0,
}: {
  state: AgentState;
  step?: string;
  since?: number;
  moved?: number;
  now?: number;
}) {
  const s = AGENT_STATES[state];
  const quiet = state === 'working' && moved ? now - moved : 0;
  return (
    <span {...stylex.props(styles.line)}>
      <span {...stylex.props(styles.word, styles[s.tone])}>
        {state === 'working' ? <Blink /> : <Icon name={s.icon} size={13} />}
        {s.label}
      </span>
      {step && <span {...stylex.props(styles.step)}>· {step}</span>}
      {!!since && !!now && state !== 'done' && <span {...stylex.props(styles.time)}>· {duration(now - since)}</span>}
      {quiet >= QUIET_S && <span {...stylex.props(styles.quiet)}>· no update for {duration(quiet)}</span>}
    </span>
  );
}
