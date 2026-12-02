import * as stylex from '@stylexjs/stylex';
import type { DocketColumnId } from '../../api/types';
import { atLimit, groupCards, type GroupBy, type SortBy } from '../../lib/docket';
import { colors, media, radius, space, text } from '../../theme/tokens.stylex';
import { ContextMenu } from '../../ui/Menu';
import type { BoardProps } from './BoardView';
import { CardRow, cardMenu } from './CardFace';
import { QuickAdd } from './QuickAdd';

const styles = stylex.create({
  list: { display: 'grid', gap: space.lg, minWidth: 0 },
  group: {
    display: 'grid',
    minWidth: 0,
    borderRadius: radius.xl,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    backgroundColor: colors.panel,
    overflow: 'clip',
  },
  // the group's name stays in sight while its rows scroll under it
  head: {
    position: 'sticky',
    top: { default: 0, [media.nav]: 52 },
    zIndex: 2,
    display: 'flex',
    alignItems: 'baseline',
    gap: space.sm,
    paddingBlock: space.sm,
    paddingInline: space.lg,
    backgroundColor: colors.raised,
    margin: 0,
    fontSize: text.sm,
    fontWeight: 600,
  },
  count: { color: colors.faint, fontWeight: 500, fontVariantNumeric: 'tabular-nums' },
  full: { color: colors.warn, fontWeight: 600 },
  means: { marginInlineStart: 'auto', color: colors.faint, fontWeight: 400, fontSize: text.xs, textAlign: 'end' },
  rows: { margin: 0, padding: 0, listStyle: 'none' },
  add: { padding: space.sm, borderTopWidth: 1, borderTopStyle: 'solid', borderTopColor: colors.line },
  empty: {
    margin: 0,
    paddingBlock: space.md,
    paddingInline: space.lg,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.line,
    color: colors.faint,
    fontSize: text.sm,
  },
});

const EMPTY: Record<DocketColumnId, string> = {
  backlog: 'Nothing waiting.',
  ready: 'Nothing ready to start.',
  working: 'The agent is not working on anything.',
  review: 'No pull requests in review.',
  done: 'Nothing done yet.',
};

/** Dense rows, grouped by column (each with its add line), by status or by priority, and sorted; like Linear's list. */
export function ListView({ group, sort, ...p }: BoardProps & { group: GroupBy; sort: SortBy }) {
  const groups = groupCards(p.cards, group, sort, p.names);
  return (
    <div {...stylex.props(styles.list)}>
      {groups.map((g) => {
        const col = group === 'column' ? (g.key as DocketColumnId) : null;
        const limit = col ? (p.d.columns.find((c) => c.id === col)?.limit ?? null) : null;
        const full = atLimit(g.cards.length, limit);
        const means = col ? p.d.columns.find((c) => c.id === col)?.done_means : '';
        return (
          <section key={g.key} {...stylex.props(styles.group)} aria-labelledby={`docket-group-${g.key}`}>
            <h2 {...stylex.props(styles.head)} id={`docket-group-${g.key}`}>
              {g.label}
              <span {...stylex.props(styles.count, full && styles.full)}>
                {limit === null ? g.cards.length : `${g.cards.length}/${limit}`}
              </span>
              {means && <span {...stylex.props(styles.means)}>{means}</span>}
            </h2>
            {(col === 'backlog' || col === 'ready') && (
              <div {...stylex.props(styles.add)}>
                <QuickAdd column={col} label={p.names[col]} team={p.d.settings.linear_team} onAdd={p.onAdd} />
              </div>
            )}
            {g.cards.length === 0 && col && <p {...stylex.props(styles.empty)}>{p.filtered ? 'No cards match.' : EMPTY[col]}</p>}
            <ul {...stylex.props(styles.rows)} aria-label={g.label}>
              {g.cards.map((card) => (
                <li key={card.id} data-card={card.id}>
                  <ContextMenu
                    entries={cardMenu(card, p.names, {
                      open: () => {
                        p.onOpen(card.id);
                      },
                      move: (c) => p.onMove(card.id, c, null),
                      assign: () => p.onAssign(card),
                    })}
                  >
                    <CardRow card={card} now={p.now} onOpen={p.onOpen} onAssign={p.onAssign} />
                  </ContextMenu>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
