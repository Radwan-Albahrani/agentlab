import * as stylex from '@stylexjs/stylex';
import { colors, font, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import type { IssueCard as DocketCard } from '@agentlab/core/docket';
import { StatusIcon } from '@/features/docket/components/IssueMarks';
import { Markdown } from '@/shared/components/Markdown';
import type { Mentions } from '@/shared/utils/mentions';

const styles = stylex.create({
  root: { display: 'grid', gap: space.sm, minWidth: 0 },
  head: { margin: 0, fontFamily: font.sans, fontSize: type.footnote, fontWeight: 600, color: colors.muted },
  list: { display: 'grid', gap: space.md, margin: 0, padding: 0, listStyle: 'none' },
  item: { display: 'grid', gridTemplateColumns: '14px minmax(0, 1fr)', gap: space.md, alignItems: 'start' },
  mark: { display: 'flex', alignItems: 'center', height: '1.45em', fontSize: type.footnote },
  text: {
    fontFamily: font.sans,
    fontSize: type.footnote,
    lineHeight: 1.45,
    color: colors.fg,
    overflowWrap: 'anywhere',
  },
  proof: { minWidth: 0, color: colors.muted, overflowWrap: 'anywhere' },
});

/** When the issue is done: each line with its tick, and its proof once met. */
export function DoneWhen({
  criteria,
  board,
  mentions,
}: {
  criteria: DocketCard['doneWhen'];
  board: string;
  mentions?: Mentions;
}) {
  return (
    <div {...stylex.props(styles.root)}>
      <p {...stylex.props(styles.head)}>Done when</p>
      <ul {...stylex.props(styles.list)}>
        {criteria.map((c) => (
          <li key={c.text} {...stylex.props(styles.item)}>
            <span {...stylex.props(styles.mark)}>
              <StatusIcon
                shape={c.met ? 'check' : 'empty'}
                fill={c.met ? 1 : 0}
                color={c.met ? colors.ok : colors.muted}
                label={c.met ? 'Met' : 'Not met yet'}
              />
            </span>
            <div {...stylex.props(styles.text)}>
              {c.text}
              {c.met && (
                <div {...stylex.props(styles.proof)}>
                  <Markdown text={c.met} board={board} mentions={mentions} compact />
                </div>
              )}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
