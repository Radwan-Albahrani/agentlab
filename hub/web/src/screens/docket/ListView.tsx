import * as stylex from '@stylexjs/stylex';
import { useMemo } from 'react';
import type { DocketCard } from '../../api/types';
import { groupCards, isClosedType, ROLE_MEANS, type GroupBy, type SortBy } from '../../lib/docket';
import { useWide } from '../../lib/useMedia';
import { colors, media, radius, space, text } from '../../theme/tokens.stylex';
import { Button } from '../../ui/Button';
import { ContextMenu } from '../../ui/Menu';
import { SwipeRows } from '../../ui/Swipe';
import { WindowRows } from '../../ui/VirtualRows';
import { quickAdds, type BoardProps } from './BoardView';
import { CardRow, cardMenu } from './CardFace';
import { StatusMark } from './pickers';
import { QuickAdd } from './QuickAdd';

// a group this long is drawn only near the view
const LONG = 80;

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
    alignItems: 'center',
    gap: space.sm,
    minHeight: 40,
    paddingBlock: space.xxs,
    paddingInlineStart: space.lg,
    paddingInlineEnd: space.xs,
    backgroundColor: colors.raised,
  },
  title: { display: 'flex', alignItems: 'center', gap: space.sm, margin: 0, fontSize: text.sm, fontWeight: 600, minWidth: 0 },
  count: { color: colors.faint, fontWeight: 500, fontVariantNumeric: 'tabular-nums' },
  means: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: colors.faint,
    fontSize: text.xs,
    display: { default: 'block', [media.phone]: 'none' },
  },
  rows: { margin: 0, padding: 0, listStyle: 'none' },
  // a long group lays out and paints only the rows near the view
  item: { contentVisibility: 'auto', containIntrinsicSize: { default: 'auto 41px', [media.phone]: 'auto 49px' } },
  add: {
    display: { default: 'block', [media.phone]: 'none' },
    padding: space.sm,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.line,
  },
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
  grow: { flexGrow: 1 },
});

/** Dense rows like Linear's list, grouped by status (each open status with its add line), priority, assignee or
 * label, and sorted. */
export function ListView({ group, sort, ...p }: BoardProps & { group: GroupBy; sort: SortBy }) {
  const groups = useMemo(() => groupCards(p.cards, group, sort, p.statuses, p.d.me), [p.cards, group, sort, p.statuses, p.d.me]);
  const statusOf = useMemo(() => new Map(p.d.statuses.map((s) => [s.id, s])), [p.d.statuses]);
  const wide = useWide();
  // the boxes show once anything is selected (a hover shows one on a desktop; a long press selects on a phone)
  const showPick = p.selected.length > 0;
  const { onMove, onAssign, onSelect, onCreate } = p;
  const row = (card: DocketCard) => {
    const selected = p.selected.includes(card.id);
    return (
      <ContextMenu
        entries={cardMenu(card, p.statuses, {
          open: () => {
            p.onOpen(card.id);
          },
          move:
            onMove &&
            ((st) => {
              onMove(card.id, st, null);
            }),
          assign: onAssign && (() => onAssign(card)),
          select:
            onSelect &&
            (() => {
              onSelect(card.id, false);
            }),
          selected,
        })}
      >
        <CardRow
          d={p.d}
          card={card}
          status={statusOf.get(card.status)}
          now={p.now}
          onOpen={p.onOpen}
          onAssign={onAssign}
          onSelect={onSelect}
          selected={selected}
          showPick={showPick}
        />
      </ContextMenu>
    );
  };
  return (
    <div {...stylex.props(styles.list)}>
      {groups.map((g) => {
        const s = g.status;
        const means = s?.role ? ROLE_MEANS[s.role] : '';
        return (
          <section key={g.key} {...stylex.props(styles.group)} aria-labelledby={`docket-group-${g.key || 'none'}`}>
            <div {...stylex.props(styles.head)}>
              <h2 {...stylex.props(styles.title)} id={`docket-group-${g.key || 'none'}`}>
                {s && <StatusMark status={s} decorative />}
                {g.label}
                <span {...stylex.props(styles.count)}>{g.cards.length}</span>
              </h2>
              <span {...stylex.props(styles.grow)} />
              {means && <span {...stylex.props(styles.means)}>{means}</span>}
              {onCreate && s && !isClosedType(s.type) && (
                <Button
                  label={`New issue in ${s.name}`}
                  icon="plus"
                  iconOnly
                  variant="quiet"
                  small
                  onClick={() => {
                    onCreate({ status: s.id });
                  }}
                />
              )}
            </div>
            {onCreate && s && quickAdds(s) && (
              <div {...stylex.props(styles.add)}>
                <QuickAdd
                  label={s.name}
                  onAdd={() => {
                    onCreate({ status: s.id });
                  }}
                />
              </div>
            )}
            {g.cards.length === 0 && (
              <p {...stylex.props(styles.empty)}>{p.filtered ? 'No issues match.' : `Nothing in ${g.label}.`}</p>
            )}
            {g.cards.length > LONG ? (
              <WindowRows
                label={g.label}
                keys={g.cards.map((c) => c.id)}
                estimate={wide ? 41 : 49}
                row={(i) => {
                  const card = g.cards[i];
                  return card && row(card);
                }}
              />
            ) : (
              <SwipeRows
                onSwipe={(i) => {
                  const card = g.cards[i];
                  if (card) p.onSwipe?.(card.id);
                }}
              >
                <ul {...stylex.props(styles.rows)} aria-label={g.label}>
                  {g.cards.map((card) => (
                    <li key={card.id} data-card={card.id} {...stylex.props(styles.item)}>
                      {row(card)}
                    </li>
                  ))}
                </ul>
              </SwipeRows>
            )}
          </section>
        );
      })}
    </div>
  );
}
