import * as stylex from '@stylexjs/stylex';
import { useEffect, useRef } from 'react';
import type { Docket, DocketCard, DocketColumnId } from '../../api/types';
import { atLimit, beforeIn, COLUMN_IDS, columnCards, movedIn } from '../../lib/docket';
import { colors, radius, space, text } from '../../theme/tokens.stylex';
import { Board, BoardColumn } from '../../ui/Board';
import { Button } from '../../ui/Button';
import { PickMenu, ContextMenu } from '../../ui/Menu';
import { Sortable, SortHandle } from '../../ui/Sortable';
import { CardFace, cardMenu, type CardHandlers } from './CardFace';
import { QuickAdd } from './QuickAdd';

const styles = stylex.create({
  // the columns side by side; a window too narrow for five scrolls them inside this box, never the page
  columns: {
    display: 'grid',
    gridTemplateColumns: 'repeat(5, minmax(196px, 1fr))',
    gap: space.lg,
    alignItems: 'stretch',
    overflowX: 'auto',
    paddingBlockEnd: space.sm,
    minWidth: 0,
  },
  column: {
    display: 'flex',
    flexDirection: 'column',
    gap: space.sm,
    minWidth: 0,
    padding: space.sm,
    borderRadius: radius.xl,
    backgroundColor: colors.sunk,
  },
  head: { display: 'grid', gap: space.xxxs, paddingInline: space.xs, paddingBlockStart: space.xxs },
  title: { display: 'flex', alignItems: 'baseline', gap: space.sm, margin: 0, fontSize: text.base, fontWeight: 600 },
  count: { fontSize: text.sm, fontWeight: 500, color: colors.faint, fontVariantNumeric: 'tabular-nums' },
  full: { color: colors.warn, fontWeight: 600 },
  means: { margin: 0, fontSize: text.xs, color: colors.faint },
  empty: {
    margin: 0,
    paddingBlock: space.lg,
    paddingInline: space.md,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: colors.line,
    fontSize: text.sm,
    color: colors.faint,
    textAlign: 'center',
  },
  // a phone shows one column: the picker is its index, a swipe goes to the next
  picker: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: space.sm, minWidth: 0 },
  dots: { display: 'flex', justifyContent: 'center', gap: space.xs, paddingBlock: space.xxs },
  dot: { width: 6, height: 6, borderRadius: '50%', backgroundColor: colors.line2 },
  dotOn: { backgroundColor: colors.fg },
  phoneColumn: { display: 'grid', gap: space.sm, minWidth: 0, touchAction: 'pan-y' },
  phoneMeans: { margin: 0, fontSize: text.sm, color: colors.faint, textAlign: 'center' },
  sortRow: { display: 'flex', alignItems: 'center', gap: space.xxs, minWidth: 0 },
  grow: { flexGrow: 1, minWidth: 0 },
});

export interface BoardProps extends CardHandlers {
  d: Docket;
  cards: DocketCard[];
  now: number;
  names: Record<DocketColumnId, string>;
  filtered: boolean;
  onMove: (id: string, column: DocketColumnId, before: string | null) => unknown;
  onAdd: (card: { title: string; column: DocketColumnId; linear: boolean; agent: boolean }) => Promise<boolean>;
}

const EMPTY: Record<DocketColumnId, string> = {
  backlog: 'Nothing waiting. Add ideas and later work here.',
  ready: 'Nothing ready. Cards here are clear enough to start; the agent takes the ones assigned to it.',
  working: 'The agent is not working on anything.',
  review: 'No pull requests in review.',
  done: 'Nothing done yet.',
};

function ColumnHead({
  d,
  id,
  count,
  names,
}: {
  d: Docket;
  id: DocketColumnId;
  count: number;
  names: Record<DocketColumnId, string>;
}) {
  const col = d.columns.find((c) => c.id === id);
  const limit = col?.limit ?? null;
  const full = atLimit(count, limit);
  return (
    <div {...stylex.props(styles.head)}>
      <h2 {...stylex.props(styles.title)} id={`docket-${id}`}>
        {names[id]}
        <span
          {...stylex.props(styles.count, full && styles.full)}
          aria-label={limit === null ? `${count} cards` : `${count} of ${limit} allowed at once`}
        >
          {limit === null ? count : `${count}/${limit}`}
        </span>
      </h2>
      {col?.done_means && <p {...stylex.props(styles.means)}>{col.done_means}</p>}
    </div>
  );
}

/** The desktop board: five columns side by side, cards dragged between and within them (or picked up with Space). */
export function DeskBoard(p: BoardProps) {
  const lists = Object.fromEntries(COLUMN_IDS.map((c) => [c, columnCards(p.cards, c).map((x) => x.id)]));
  const byId = new Map(p.cards.map((c) => [c.id, c]));
  return (
    <div {...stylex.props(styles.columns)}>
      <Board
        lists={lists}
        columns={COLUMN_IDS}
        names={(key) => byId.get(key)?.title ?? key}
        columnNames={(c) => p.names[c as DocketColumnId]}
        onMove={(id, column, before) => p.onMove(id, column as DocketColumnId, before)}
      >
        {(shown) =>
          COLUMN_IDS.map((col) => {
            const ids = shown[col] ?? [];
            return (
              <section key={col} {...stylex.props(styles.column)} aria-labelledby={`docket-${col}`}>
                <ColumnHead d={p.d} id={col} count={p.cards.filter((c) => c.column === col).length} names={p.names} />
                {(col === 'backlog' || col === 'ready') && (
                  <QuickAdd column={col} label={p.names[col]} team={p.d.settings.linear_team} onAdd={p.onAdd} />
                )}
                {ids.length === 0 && <p {...stylex.props(styles.empty)}>{p.filtered ? 'No cards match here.' : EMPTY[col]}</p>}
                <BoardColumn id={col} label={p.names[col]} cards={ids}>
                  {(key) => {
                    const card = byId.get(key);
                    return card && <MenuCard card={card} {...p} />;
                  }}
                </BoardColumn>
              </section>
            );
          })
        }
      </Board>
    </div>
  );
}

function MenuCard({ card, ...p }: BoardProps & { card: DocketCard }) {
  return (
    <ContextMenu
      entries={cardMenu(card, p.names, {
        open: () => {
          p.onOpen(card.id);
        },
        move: (c) => p.onMove(card.id, c, null),
        assign: () => p.onAssign(card),
      })}
    >
      <CardFace card={card} now={p.now} onOpen={p.onOpen} onAssign={p.onAssign} />
    </ContextMenu>
  );
}

/** A phone's board: one column at a time, picked from the menu or by swiping; a long press moves a card, its grip
 * reorders it. */
export function PhoneBoard({
  column,
  onColumn,
  ...p
}: BoardProps & { column: DocketColumnId; onColumn: (c: DocketColumnId) => void }) {
  const area = useRef<HTMLDivElement>(null);
  const at = COLUMN_IDS.indexOf(column);
  const go = (step: number) => {
    const next = COLUMN_IDS[at + step];
    if (next) onColumn(next);
  };
  const goRef = useRef(go);
  useEffect(() => {
    goRef.current = go;
  });
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    let start: { x: number; y: number } | null = null;
    const down = (e: TouchEvent) => {
      const t = e.touches[0];
      start = t ? { x: t.clientX, y: t.clientY } : null;
    };
    const up = (e: TouchEvent) => {
      const t = e.changedTouches[0];
      if (!start || !t) return;
      const dx = t.clientX - start.x;
      const dy = t.clientY - start.y;
      if (Math.abs(dx) > 60 && Math.abs(dx) > 2 * Math.abs(dy)) goRef.current(dx < 0 ? 1 : -1);
      start = null;
    };
    el.addEventListener('touchstart', down, { passive: true });
    el.addEventListener('touchend', up, { passive: true });
    return () => {
      el.removeEventListener('touchstart', down);
      el.removeEventListener('touchend', up);
    };
  }, []);
  const count = (c: DocketColumnId) => p.cards.filter((x) => x.column === c).length;
  const limitOf = (c: DocketColumnId) => p.d.columns.find((x) => x.id === c)?.limit ?? null;
  const caption = (c: DocketColumnId) => {
    const limit = limitOf(c);
    return `${p.names[c]} · ${limit === null ? count(c) : `${count(c)}/${limit}`}`;
  };
  const cards = columnCards(p.cards, column);
  const byId = new Map(cards.map((c) => [c.id, c]));
  const means = p.d.columns.find((c) => c.id === column)?.done_means;
  return (
    <>
      <div {...stylex.props(styles.picker)}>
        <Button
          label="Previous column"
          icon="back"
          iconOnly
          variant="quiet"
          disabled={at === 0}
          onClick={() => {
            go(-1);
          }}
        />
        <PickMenu
          label={caption(column)}
          icon="board"
          value={column}
          options={COLUMN_IDS.map((c) => ({ value: c, label: caption(c) }))}
          onChange={onColumn}
        />
        <Button
          label="Next column"
          icon="next"
          iconOnly
          variant="quiet"
          disabled={at === COLUMN_IDS.length - 1}
          onClick={() => {
            go(1);
          }}
        />
      </div>
      <div {...stylex.props(styles.dots)} aria-hidden>
        {COLUMN_IDS.map((c) => (
          <span key={c} {...stylex.props(styles.dot, c === column && styles.dotOn)} />
        ))}
      </div>
      <div ref={area} {...stylex.props(styles.phoneColumn)}>
        {means && <p {...stylex.props(styles.phoneMeans)}>{means}</p>}
        {(column === 'backlog' || column === 'ready') && (
          <QuickAdd column={column} label={p.names[column]} team={p.d.settings.linear_team} onAdd={p.onAdd} />
        )}
        {cards.length === 0 && <p {...stylex.props(styles.empty)}>{p.filtered ? 'No cards match here.' : EMPTY[column]}</p>}
        <Sortable
          label={p.names[column]}
          order={cards.map((c) => c.id)}
          names={(key) => byId.get(key)?.title ?? key}
          onReorder={(order) => {
            const moved = movedIn(
              cards.map((c) => c.id),
              order,
            );
            if (moved) return p.onMove(moved, column, beforeIn(order, moved));
          }}
        >
          {(key) => {
            const card = byId.get(key);
            return (
              card && (
                <div {...stylex.props(styles.sortRow)} data-card={key}>
                  <SortHandle item={key} label={`Reorder ${card.title}`} />
                  <div {...stylex.props(styles.grow)}>
                    <MenuCard card={card} {...p} />
                  </div>
                </div>
              )
            );
          }}
        </Sortable>
      </div>
    </>
  );
}
