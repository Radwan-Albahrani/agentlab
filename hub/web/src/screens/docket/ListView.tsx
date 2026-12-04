import * as stylex from '@stylexjs/stylex';
import { memo, useMemo, useRef } from 'react';
import type { DocketCard, DocketStatus } from '../../api/types';
import { groupCards, isClosedType, ROLE_MEANS, type GroupBy, type SortBy } from '../../lib/docket';
import { useWide } from '../../lib/useMedia';
import { colors, media, space, text } from '../../theme/tokens.stylex';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { ContextMenu } from '../../ui/Menu';
import { Section } from '../../ui/page';
import { SwipeRows } from '../../ui/Swipe';
import { useFlip } from '../../ui/motion';
import { WindowRows } from '../../ui/VirtualRows';
import { quickAdds, type BoardProps } from './BoardView';
import { CardRow, cardMenu } from './CardFace';
import { StatusMark } from './pickers';
import { QuickAdd } from './QuickAdd';

// a group this long is drawn only near the view
const LONG = 80;

const styles = stylex.create({
  // groups apart as the hub's sections are
  list: { display: 'grid', gap: space.huge, minWidth: 0 },
  // every part draws its own top hairline, as the hub's rows do; the card hides the first one
  body: { display: 'grid', marginBlockStart: -1, minWidth: 0 },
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
    paddingBlock: space.lg,
    paddingInline: space.xxl,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.line,
    color: colors.faint,
    fontSize: text.sm,
  },
});

/** Dense rows like Linear's list, grouped by status (each open status with its add line), priority, assignee or
 * label, and sorted. */
export function ListView({ group, sort, ...p }: BoardProps & { group: GroupBy; sort: SortBy }) {
  const groups = useMemo(() => groupCards(p.cards, group, sort, p.statuses, p.d.me), [p.cards, group, sort, p.statuses, p.d.me]);
  const statusOf = useMemo(() => new Map(p.d.statuses.map((s) => [s.id, s])), [p.d.statuses]);
  // a row whose status changes slides to its new group
  const flipRoot = useRef<HTMLDivElement>(null);
  useFlip(flipRoot, p.cards);
  const wide = useWide();
  // the boxes show once anything is selected (a hover shows one on a desktop; a long press selects on a phone)
  const showPick = p.selected.length > 0;
  const { onCreate } = p;
  const row = (card: DocketCard) => (
    <ListRow
      d={p.d}
      card={card}
      status={statusOf.get(card.status)}
      statuses={p.statuses}
      onOpen={p.onOpen}
      onMove={p.onMove}
      onAssign={p.onAssign}
      onSelect={p.onSelect}
      onStatus={p.onStatus}
      selected={p.selected.includes(card.id)}
      showPick={showPick}
    />
  );
  return (
    <div ref={flipRoot} data-flip-root {...stylex.props(styles.list)}>
      {groups.map((g) => {
        const s = g.status;
        const means = s?.role ? ROLE_MEANS[s.role] : '';
        return (
          <Section
            key={g.key}
            title={g.label}
            named
            sticky
            lead={s && <StatusMark status={s} decorative />}
            // the count, and on a desktop what the status means
            sub={wide && means ? `${g.cards.length} · ${means}` : g.cards.length}
            right={
              onCreate &&
              s &&
              !isClosedType(s.type) && (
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
              )
            }
          >
            <Card>
              <div {...stylex.props(styles.body)}>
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
                        <li key={card.id} data-card={card.id} data-flip={card.id} {...stylex.props(styles.item)}>
                          {row(card)}
                        </li>
                      ))}
                    </ul>
                  </SwipeRows>
                )}
              </div>
            </Card>
          </Section>
        );
      })}
    </div>
  );
}

// a row draws again only when what it was given changes: a filter redraws only the rows that come or go
const ListRow = memo(function ListRow({
  card,
  statuses,
  onMove,
  selected,
  ...p
}: Pick<BoardProps, 'd' | 'statuses' | 'onOpen' | 'onMove' | 'onAssign' | 'onSelect' | 'onStatus'> & {
  card: DocketCard;
  status: DocketStatus | undefined;
  selected: boolean;
  showPick: boolean;
}) {
  const { onAssign, onSelect } = p;
  return (
    <ContextMenu
      entries={cardMenu(card, statuses, {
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
      <CardRow {...p} card={card} selected={selected} />
    </ContextMenu>
  );
});
