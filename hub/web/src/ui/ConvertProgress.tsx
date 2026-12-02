import * as stylex from '@stylexjs/stylex';
import { Progress } from 'liquid-glass-ui-sdk';
import type { Convert } from '../api/types';
import { CONVERTING, convertLine } from '../lib/convert';
import { colors, font, space, text } from '../theme/tokens.stylex';
import { ActButton } from './actions';
import { Card } from './Card';
import { Icon } from './Icon';
import { Badge } from './status';

const styles = stylex.create({
  stuck: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space.sm, fontSize: text.sm, color: colors.warn },
  why: { flex: '1', minWidth: 0, overflowWrap: 'anywhere' },
  plain: { fontSize: text.sm, color: colors.muted },
  row: {
    display: 'grid',
    gap: space.sm,
    paddingBlock: space.lg,
    paddingInline: space.xxl,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.line,
    marginBlockStart: -1,
  },
  head: { display: 'flex', alignItems: 'center', gap: space.xs, minWidth: 0 },
  name: {
    fontFamily: font.mono,
    fontSize: text.sm,
    fontWeight: 500,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    minWidth: 0,
    marginInlineEnd: space.xs,
  },
});

/** Every conversion under way, a row each: the disk (its person's email, or the pool), its agents and its progress. */
export function Conversions({ list, retry, names = {} }: { list: Convert[]; retry?: boolean; names?: Record<string, string> }) {
  return (
    <Card>
      {list.map((c) => (
        <div key={c.disk} {...stylex.props(styles.row)}>
          <div {...stylex.props(styles.head)}>
            <span {...stylex.props(styles.name)}>{c.disk === 'pool' ? 'Agents pool' : (names[c.disk] ?? c.disk)}</span>
            {(c.agents ?? []).map((a) => (
              <Badge key={a} name={a} size="xs" />
            ))}
          </div>
          <ConvertProgress c={c} retry={retry} />
        </div>
      ))}
    </Card>
  );
}

/** One disk's conversion to btrfs: its line over a progress bar, or what holds it up (with Retry for an admin). */
export function ConvertProgress({ c, retry }: { c: Convert; retry?: boolean }) {
  const { text: line, value, stuck } = convertLine(c);
  const label = `${CONVERTING} · ${line}`;
  if (stuck) {
    return (
      <div {...stylex.props(styles.stuck)}>
        <Icon name="alert" size={16} />
        <span {...stylex.props(styles.why)}>{label}</span>
        {retry && c.state !== 'blocked' && (
          <ActButton label="Retry" icon="refresh" small url={`/api/storage/convert/${c.disk}/retry`} />
        )}
      </div>
    );
  }
  return value === undefined ? <div {...stylex.props(styles.plain)}>{label}</div> : <Progress value={value} label={label} />;
}
