import * as stylex from '@stylexjs/stylex';
import { useEffect, useRef } from 'react';
import type { Docket, DocketCard, DocketStatus } from '../../api/types';
import { atLimit, beforeIn, columnCards, movedIn } from '../../lib/docket';
import { colors, radius, space, text } from '../../theme/tokens.stylex';
import { Board, BoardColumn } from '../../ui/Board';
import { Button } from '../../ui/Button';
import { ContextMenu, PickMenu } from '../../ui/Menu';
import { Sortable, SortHandle } from '../../ui/Sortable';
import { CardFace, cardMenu, type CardHandlers } from './CardFace';
import type { IssuePreset } from './CreateIssue';
import { StatusMark } from './pickers';
import { QuickAdd, type QuickCard } from './QuickAdd';

const styles = stylex.create({
  // the columns side by side; a window too narrow for them scrolls them inside this box, never the page
  columns: (n: number) => ({
    display: 'grid',
    gridTemplateColumns: `repeat(${n}, minmax(208px, 1fr))`,
    gap: space.lg,
    alignItems: 'stretch',
    overflowX: 'auto',
    paddingBlockEnd: space.sm,
    minWidth: 0,
  }),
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
  titleRow: { display: 'flex', alignItems: 'center', gap: space.xs, minWidth: 0 },
  title: { display: 'flex', alignItems: 'center', gap: space.sm, margin: 0, fontSize: text.base, fontWeight: 600, minWidth: 0 },
  grow: { flexGrow: 1 },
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
  sortCard: { flexGrow: 1, minWidth: 0 },
});

export interface BoardProps extends CardHandlers {
  d: Docket;
  cards: DocketCard[];
  statuses: DocketStatus[]; // the ones shown, in order
  now: number;
  filtered: boolean;
  selected: string[];
  onMove: (id: string, status: string, before: string | null) => unknown;
  onAdd: (card: QuickCard) => Promise<boolean>;
  onCreate: (preset: IssuePreset) => void;
}

/** Where an issue in this status is added from a line at its top: the ones not started yet. */
export const quickAdds = (s: DocketStatus) => s.type === 'backlog' || s.type === 'unstarted';

const EMPTY: Partial<Record<DocketStatus['role'], string>> = {
  backlog: 'Nothing waiting. Add ideas and later work here.',
  ready: 'Nothing ready. Issues here are clear enough to start; the agent takes the ones assigned to it.',
  working: 'The agent is not working on anything.',
  review: 'No pull requests in review.',
  done: 'Nothing done yet.',
};
const emptyText = (s: DocketStatus, filtered: boolean) =>
  filtered ? 'No issues match here.' : (EMPTY[s.role] ?? `Nothing in ${s.name}.`);

function ColumnHead({ s, count, onCreate }: { s: DocketStatus; count: number; onCreate: (preset: IssuePreset) => void }) {
  const full = atLimit(count, s.limit);
  return (
    <div {...stylex.props(styles.head)}>
      <div {...stylex.props(styles.titleRow)}>
        <h2 {...stylex.props(styles.title)} id={`docket-${s.id}`}>
          <StatusMark status={s} decorative />
          {s.name}
          <span
            {...stylex.props(styles.count, full && styles.full)}
            aria-label={s.limit === null ? `${count} issues` : `${count} of ${s.limit} allowed at once`}
          >
            {s.limit === null ? count : `${count}/${s.limit}`}
          </span>
        </h2>
        <span {...stylex.props(styles.grow)} />
        {s.type !== 'completed' && s.type !== 'canceled' && (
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
      {s.means && <p {...stylex.props(styles.means)}>{s.means}</p>}
    </div>
  );
}

/** The desktop board: a column per status side by side, cards dragged between and within them (or picked up with
 * Space). */
export function DeskBoard(p: BoardProps) {
  const ids = p.statuses.map((s) => s.id);
  const lists = Object.fromEntries(ids.map((s) => [s, columnCards(p.cards, s).map((x) => x.id)]));
  const byId = new Map(p.cards.map((c) => [c.id, c]));
  const name = (s: string) => p.statuses.find((x) => x.id === s)?.name ?? s;
  return (
    <div {...stylex.props(styles.columns(ids.length))}>
      <Board
        lists={lists}
        columns={ids}
        names={(key) => byId.get(key)?.title ?? key}
        columnNames={name}
        onMove={(id, status, before) => p.onMove(id, status, before)}
      >
        {(shown) =>
          p.statuses.map((s) => {
            const keys = shown[s.id] ?? [];
            return (
              <section key={s.id} {...stylex.props(styles.column)} aria-labelledby={`docket-${s.id}`}>
                <ColumnHead s={s} count={lists[s.id]?.length ?? 0} onCreate={p.onCreate} />
                {quickAdds(s) && (
                  <QuickAdd
                    status={s.id}
                    label={s.name}
                    team={p.d.settings.linear_team}
                    onAdd={p.onAdd}
                    onMore={(title) => {
                      p.onCreate({ status: s.id, title });
                    }}
                  />
                )}
                {keys.length === 0 && <p {...stylex.props(styles.empty)}>{emptyText(s, p.filtered)}</p>}
                <BoardColumn id={s.id} label={s.name} cards={keys}>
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
  const selected = p.selected.includes(card.id);
  return (
    <ContextMenu
      entries={cardMenu(card, p.statuses, {
        open: () => {
          p.onOpen(card.id);
        },
        move: (s) => p.onMove(card.id, s, null),
        assign: () => p.onAssign(card),
        select: p.onSelect && (() => p.onSelect?.(card.id, false)),
        selected,
      })}
    >
      <CardFace
        d={p.d}
        card={card}
        now={p.now}
        onOpen={p.onOpen}
        onAssign={p.onAssign}
        onSelect={p.onSelect}
        selected={selected}
        showPick={p.selected.length > 0}
      />
    </ContextMenu>
  );
}

/** A phone's board: one status at a time, picked from the menu or by swiping; a long press moves a card, its grip
 * reorders it. */
export function PhoneBoard({ column, onColumn, ...p }: BoardProps & { column: string; onColumn: (status: string) => void }) {
  const area = useRef<HTMLDivElement>(null);
  const ids = p.statuses.map((s) => s.id);
  const at = Math.max(0, ids.indexOf(column));
  const status = p.statuses[at];
  const go = (step: number) => {
    const next = ids[at + step];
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
  const counts = new Map<string, number>();
  for (const c of p.cards) counts.set(c.status, (counts.get(c.status) ?? 0) + 1);
  const caption = (s: DocketStatus) => {
    const n = counts.get(s.id) ?? 0;
    return `${s.name} · ${s.limit === null ? n : `${n}/${s.limit}`}`;
  };
  if (!status) return null;
  const cards = columnCards(p.cards, status.id);
  const byId = new Map(cards.map((c) => [c.id, c]));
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
          label={caption(status)}
          icon="board"
          value={status.id}
          options={p.statuses.map((s) => ({ value: s.id, label: caption(s) }))}
          onChange={onColumn}
        />
        <Button
          label="Next column"
          icon="next"
          iconOnly
          variant="quiet"
          disabled={at === ids.length - 1}
          onClick={() => {
            go(1);
          }}
        />
      </div>
      <div {...stylex.props(styles.dots)} aria-hidden>
        {ids.map((s) => (
          <span key={s} {...stylex.props(styles.dot, s === status.id && styles.dotOn)} />
        ))}
      </div>
      <div ref={area} {...stylex.props(styles.phoneColumn)}>
        {status.means && <p {...stylex.props(styles.phoneMeans)}>{status.means}</p>}
        {quickAdds(status) && (
          <QuickAdd
            status={status.id}
            label={status.name}
            team={p.d.settings.linear_team}
            onAdd={p.onAdd}
            onMore={(title) => {
              p.onCreate({ status: status.id, title });
            }}
          />
        )}
        {cards.length === 0 && <p {...stylex.props(styles.empty)}>{emptyText(status, p.filtered)}</p>}
        <Sortable
          label={status.name}
          order={cards.map((c) => c.id)}
          names={(key) => byId.get(key)?.title ?? key}
          onReorder={(order) => {
            const moved = movedIn(
              cards.map((c) => c.id),
              order,
            );
            if (moved) return p.onMove(moved, status.id, beforeIn(order, moved));
          }}
        >
          {(key) => {
            const card = byId.get(key);
            return (
              card && (
                <div {...stylex.props(styles.sortRow)} data-card={key}>
                  <SortHandle item={key} label={`Reorder ${card.title}`} />
                  <div {...stylex.props(styles.sortCard)}>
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
