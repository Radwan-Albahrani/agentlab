import * as stylex from '@stylexjs/stylex';
import { memo, useEffect, useRef, type ReactNode } from 'react';
import type { DocketBoard, DocketCard, DocketStatus } from '../../api/types';
import { beforeIn, columnCards, movedIn, ROLE_MEANS, sec } from '../../lib/docket';
import { plural } from '../../lib/format';
import { colors, radius, space, text } from '../../theme/tokens.stylex';
import { Board, BoardColumn, laidOnce, laidWhenIdle, useLaidOnce, useLaidWhenIdle } from '../../ui/Board';
import { Button, Pressable } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { captureFlip, useFlip } from '../../ui/motion';
import { ContextMenu } from '../../ui/Menu';
import { Section } from '../../ui/page';
import { Sortable, SortHandle } from '../../ui/Sortable';
import { CardFace, cardMenu, type CardHandlers } from './CardFace';
import type { IssuePreset } from './CreateIssue';
import { StatusMark } from './pickers';
import { useFolded, type Display } from './prefs';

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
  list: { display: 'grid', gap: space.sm, margin: 0, padding: 0, listStyle: 'none', minWidth: 0 },
  head: { display: 'grid', gap: space.xxxs, paddingInline: space.xs, paddingBlockStart: space.xxs },
  titleRow: { display: 'flex', alignItems: 'center', gap: space.xs, minWidth: 0 },
  title: { display: 'flex', alignItems: 'center', gap: space.sm, margin: 0, fontSize: text.base, fontWeight: 600, minWidth: 0 },
  grow: { flexGrow: 1 },
  count: { fontSize: text.sm, fontWeight: 500, color: colors.faint, fontVariantNumeric: 'tabular-nums' },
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
  // a phone shows one column: its title is the switch, the arrows and dots step, a swipe goes to the next
  pager: { display: 'flex', alignItems: 'center', gap: space.xxs },
  dots: { display: 'flex', alignItems: 'center', gap: space.xs },
  dot: { width: 6, height: 6, borderRadius: '50%', backgroundColor: colors.line2 },
  dotOn: { backgroundColor: colors.fg },
  phoneColumn: { display: 'grid', gap: space.sm, minWidth: 0, touchAction: 'pan-y' },
  // the shown columns, then the hidden ones as a narrow list at the right
  desk: { display: 'grid', gap: space.md, minWidth: 0 },
  deskRow: { display: 'flex', alignItems: 'flex-start', gap: space.lg, minWidth: 0 },
  deskColumns: { flexGrow: 1, minWidth: 0 },
  window: { fontSize: text.sm, fontWeight: 400, color: colors.faint },
  hiddenList: { display: 'grid', gap: space.xs, flexShrink: 0, width: 220, paddingBlockStart: space.xs },
  hiddenHead: { margin: 0, paddingInline: space.xs, fontSize: text.sm, fontWeight: 600, color: colors.muted },
  hiddenRow: {
    appearance: 'none',
    display: 'flex',
    alignItems: 'center',
    gap: space.sm,
    width: '100%',
    minHeight: 36,
    paddingInline: space.md,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    backgroundColor: { default: colors.sunk, ':hover': colors.hover },
    color: colors.fg,
    fontFamily: 'inherit',
    fontSize: text.sm,
    textAlign: 'start',
    cursor: 'pointer',
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.accent}` },
  },
  more: { display: 'flex', justifyContent: 'center' },
  foot: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space.sm,
    fontSize: text.sm,
    color: colors.faint,
  },
  footCount: { color: colors.muted, fontWeight: 600, fontVariantNumeric: 'tabular-nums' },
  auto: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xxs,
    height: 20,
    paddingInline: space.xs,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    fontSize: text.xs,
    color: colors.muted,
    whiteSpace: 'nowrap',
  },
});

/** What the board and the list show and do; a viewer's has no moves, picks or new issues. */
export interface BoardProps extends CardHandlers {
  d: DocketBoard;
  cards: DocketCard[];
  statuses: DocketStatus[]; // the ones shown, in order
  now: number;
  filtered: boolean;
  selected: string[];
  onMove?: (id: string, status: string, before: string | null) => unknown;
  onCreate?: (preset: IssuePreset) => void;
  onSwipe?: (id: string) => void; // a row swiped left: its status picker
  display: Display;
  onDisplay?: (change: Partial<Display>) => void;
  hidden: number; // issues the display options hide outside the board's own (canceled ones)
  onShowOptions?: () => void; // opens the display options
}

/** Where an issue in this status is added from a line at its top: the ones not started yet. */
export const quickAdds = (s: DocketStatus) => s.type === 'backlog' || s.type === 'unstarted';

const EMPTY: Partial<Record<NonNullable<DocketStatus['role']>, string>> = {
  backlog: 'Nothing waiting. Add ideas and later work here.',
  ready: 'Nothing ready. Issues here are clear enough to start; agents take the ones assigned to them.',
  working: 'No agent is working on anything.',
  review: 'No pull requests in review.',
  done: 'Nothing done yet.',
};
const emptyText = (s: DocketStatus, filtered: boolean) =>
  filtered ? 'No issues match here.' : ((s.role && EMPTY[s.role]) ?? `Nothing in ${s.name}.`);
const meansOf = (s: DocketStatus) => (s.role ? ROLE_MEANS[s.role] : '');
const WEEK = 7 * 86_400;

/** Agents pick up what is in Ready on their own (a board setting the pipeline may carry). */
const autoPickup = (d: DocketBoard, s: DocketStatus) => s.role === 'ready' && d.board.pipeline.on && d.board.pipeline.autoPickup;

function ColumnHead({
  d,
  s,
  count,
  onCreate,
  since,
  onHide,
}: {
  d: DocketBoard;
  s: DocketStatus;
  count: number;
  onCreate?: (preset: IssuePreset) => void;
  since?: string; // how far back it shows (Done's past week)
  onHide?: () => void; // an empty column shown on request goes back to the hidden list
}) {
  return (
    <div {...stylex.props(styles.head)}>
      <div {...stylex.props(styles.titleRow)}>
        <h2 {...stylex.props(styles.title)} id={`docket-${s.id}`}>
          {/* what the status means to agents, on a hover of its mark */}
          <span title={meansOf(s) || undefined}>
            <StatusMark status={s} decorative />
          </span>
          {s.name}
          <span {...stylex.props(styles.count)} aria-label={`${count} issues`}>
            {count}
          </span>
          {since && <span {...stylex.props(styles.window)}>{since}</span>}
        </h2>
        {autoPickup(d, s) && <AutoMark />}
        <span {...stylex.props(styles.grow)} />
        {onHide && <Button label={`Hide ${s.name}`} icon="eye" iconOnly variant="quiet" small onClick={onHide} />}
        {onCreate && s.type !== 'completed' && s.type !== 'canceled' && (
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
    </div>
  );
}

/** "auto" by Ready's name: agents pick up what is there without being asked. */
function AutoMark() {
  return (
    <span {...stylex.props(styles.auto)} title="Agents pick up what's here">
      <Icon name="bot" size={12} />
      auto
    </span>
  );
}

/** The desktop board, as Linear's: a column per status side by side, cards dragged between and within them (or
 * picked up with Space); empty columns wait in a Hidden columns list at the right until shown, Done shows its past
 * week, and a line under the board counts what the display options hide. A viewer's board only shows them. */
export function DeskBoard(p: BoardProps) {
  const { onMove, onCreate, onDisplay, onShowOptions, display } = p;
  // the empty columns the person asked to see, per board
  const [asked, toggleFolded] = useFolded(`shown-columns.${p.d.board.key}`, []);
  // a column shown or hidden: the others slide over, the new one pops in
  const flipRoot = useRef<HTMLDivElement>(null);
  useFlip(flipRoot, p.cards, asked);
  useLaidWhenIdle(flipRoot);
  const toggleAsked = (id: string) => {
    captureFlip();
    toggleFolded(id);
  };
  const all = Object.fromEntries(p.statuses.map((s) => [s.id, columnCards(p.cards, s.id)]));
  // Done's past week, unless the display shows all of it
  const windowed = (s: DocketStatus) => s.type === 'completed' && display.done === 'week';
  const inWindow = (c: DocketCard) => sec(c.entered) >= p.now - WEEK;
  const lists = Object.fromEntries(
    p.statuses.map((s) => [s.id, (all[s.id] ?? []).filter((c) => !windowed(s) || inWindow(c)).map((c) => c.id)]),
  );
  const older = (s: DocketStatus) => (all[s.id]?.length ?? 0) - (lists[s.id]?.length ?? 0);
  const outside = p.statuses.reduce((n, s) => n + older(s), 0);
  const empty = (s: DocketStatus) => (all[s.id]?.length ?? 0) === 0;
  const shownStatuses = p.statuses.filter((s) => display.empty || !empty(s) || asked.has(s.id));
  const hiddenStatuses = p.statuses.filter((s) => !shownStatuses.includes(s));
  const ids = shownStatuses.map((s) => s.id);
  const byId = new Map(p.cards.map((c) => [c.id, c]));
  const name = (s: string) => p.statuses.find((x) => x.id === s)?.name ?? s;
  const hiddenCount = p.hidden + outside;
  const column = (s: DocketStatus, keys: string[], cards: ReactNode) => (
    <section key={s.id} {...stylex.props(styles.column)} aria-labelledby={`docket-${s.id}`} data-flip={`col:${s.id}`}>
      <ColumnHead
        d={p.d}
        s={s}
        count={lists[s.id]?.length ?? 0}
        onCreate={onCreate}
        since={windowed(s) ? 'Past week' : undefined}
        onHide={
          !display.empty && empty(s) && asked.has(s.id)
            ? () => {
                toggleAsked(s.id);
              }
            : undefined
        }
      />
      {keys.length === 0 && <p {...stylex.props(styles.empty)}>{emptyText(s, p.filtered)}</p>}
      {cards}
      {windowed(s) && older(s) > 0 && onDisplay && (
        <div {...stylex.props(styles.more)}>
          <Button
            label={`${older(s)} more · Show all`}
            variant="quiet"
            small
            onClick={() => {
              onDisplay({ done: 'all' });
            }}
          />
        </div>
      )}
    </section>
  );
  const columns = !onMove ? (
    <div {...stylex.props(styles.columns(ids.length))}>
      {shownStatuses.map((s) => {
        const keys = lists[s.id] ?? [];
        return column(
          s,
          keys,
          <ul {...stylex.props(styles.list)} aria-label={s.name}>
            {keys.map((key) => {
              const card = byId.get(key);
              return (
                card && (
                  <li key={key} data-card={key} data-flip={key} {...stylex.props(laidWhenIdle)}>
                    <MenuCard {...cardProps(p, card)} laid />
                  </li>
                )
              );
            })}
          </ul>,
        );
      })}
    </div>
  ) : (
    <div {...stylex.props(styles.columns(ids.length))}>
      <Board
        lists={lists}
        columns={ids}
        names={(key) => byId.get(key)?.title ?? key}
        columnNames={name}
        onMove={(id, status, before) => onMove(id, status, before)}
      >
        {(shown) =>
          shownStatuses.map((s) => {
            const keys = shown[s.id] ?? [];
            return column(
              s,
              keys,
              <BoardColumn id={s.id} label={s.name} cards={keys}>
                {(key) => {
                  const card = byId.get(key);
                  return card && <MenuCard {...cardProps(p, card)} laid />;
                }}
              </BoardColumn>,
            );
          })
        }
      </Board>
    </div>
  );
  return (
    <div {...stylex.props(styles.desk)}>
      <div ref={flipRoot} data-flip-root {...stylex.props(styles.deskRow)}>
        <div {...stylex.props(styles.deskColumns)}>{columns}</div>
        {hiddenStatuses.length > 0 && (
          <section {...stylex.props(styles.hiddenList)} aria-labelledby="docket-hidden-columns" data-flip="hidden-columns">
            <h2 {...stylex.props(styles.hiddenHead)} id="docket-hidden-columns">
              Hidden columns
            </h2>
            {hiddenStatuses.map((s) => (
              <div key={s.id} data-flip={`hidden:${s.id}`}>
                <Pressable
                  look={styles.hiddenRow}
                  label={`Show ${s.name}, ${all[s.id]?.length ?? 0} issues`}
                  onClick={() => {
                    toggleAsked(s.id);
                  }}
                >
                  <StatusMark status={s} decorative />
                  <span {...stylex.props(styles.grow)}>{s.name}</span>
                  <span {...stylex.props(styles.count)}>{all[s.id]?.length ?? 0}</span>
                </Pressable>
              </div>
            ))}
          </section>
        )}
      </div>
      {hiddenCount > 0 && (
        <p {...stylex.props(styles.foot)}>
          <span>
            <span {...stylex.props(styles.footCount)}>{plural(hiddenCount, 'issue')}</span> hidden by display options
          </span>
          {onShowOptions && <Button label="Show options" variant="quiet" small onClick={onShowOptions} />}
        </p>
      )}
    </div>
  );
}

// what a card is given: never the list it is in, so a filter redraws only the cards that come or go
const cardProps = (p: BoardProps, card: DocketCard) => ({
  card,
  d: p.d,
  statuses: p.statuses,
  onOpen: p.onOpen,
  onMove: p.onMove,
  onAssign: p.onAssign,
  onSelect: p.onSelect,
  onStatus: p.onStatus,
  display: p.display,
  selected: p.selected.includes(card.id),
  picking: p.selected.length > 0,
});

// a card draws again only when what it was given changes: opening an issue or another card's change leaves it be
const MenuCard = memo(function MenuCard({
  card,
  selected,
  picking,
  sortable,
  laid,
  ...p
}: Pick<BoardProps, 'd' | 'statuses' | 'onOpen' | 'onMove' | 'onAssign' | 'onSelect' | 'onStatus' | 'display'> & {
  card: DocketCard;
  selected: boolean;
  picking: boolean; // some card is selected: every card shows its box
  sortable?: boolean; // a grip reorders it
  laid?: boolean;
}) {
  const { onMove, onAssign, onSelect } = p;
  return (
    <ContextMenu
      entries={cardMenu(card, p.statuses, {
        open: () => {
          p.onOpen(card.id);
        },
        move:
          onMove &&
          ((s) => {
            onMove(card.id, s, null);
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
      <CardFace
        d={p.d}
        card={card}
        onOpen={p.onOpen}
        onAssign={onAssign}
        onSelect={onSelect}
        onStatus={p.onStatus}
        selected={selected}
        showPick={picking}
        handle={sortable && <SortHandle item={card.id} label={`Reorder ${card.title}`} />}
        laid={laid}
        display={p.display}
      />
    </ContextMenu>
  );
});

/** A phone's board: one status at a time, picked from the menu or by swiping; a long press moves a card, its grip
 * reorders it. */
export function PhoneBoard({ column, onColumn, ...p }: BoardProps & { column: string; onColumn: (status: string) => void }) {
  const area = useRef<HTMLDivElement>(null);
  useLaidOnce(area);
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
  if (!status) return null;
  const cards = columnCards(p.cards, status.id);
  const byId = new Map(cards.map((c) => [c.id, c]));
  const count = counts.get(status.id) ?? 0;
  const { onMove } = p;
  // the column's name is its switch, as a hub section's is; the arrows and dots step through the columns
  return (
    <Section
      title={status.name}
      lead={<StatusMark status={status} decorative />}
      sub={
        autoPickup(p.d, status) ? (
          <span {...stylex.props(styles.titleRow)}>
            {count}
            <AutoMark />
          </span>
        ) : (
          count
        )
      }
      views={{
        sections: p.statuses.map((s) => ({ value: s.id, label: s.name, icon: 'board', count: counts.get(s.id) ?? 0 })),
        value: status.id,
        onChange: onColumn,
      }}
      right={
        <span {...stylex.props(styles.pager)}>
          <Button
            label="Previous column"
            icon="back"
            iconOnly
            variant="quiet"
            small
            disabled={at === 0}
            onClick={() => {
              go(-1);
            }}
          />
          <span {...stylex.props(styles.dots)} aria-hidden>
            {ids.map((s) => (
              <span key={s} {...stylex.props(styles.dot, s === status.id && styles.dotOn)} />
            ))}
          </span>
          <Button
            label="Next column"
            icon="next"
            iconOnly
            variant="quiet"
            small
            disabled={at === ids.length - 1}
            onClick={() => {
              go(1);
            }}
          />
        </span>
      }
    >
      <div ref={area} {...stylex.props(styles.phoneColumn)}>
        {cards.length === 0 && <p {...stylex.props(styles.empty)}>{emptyText(status, p.filtered)}</p>}
        {onMove ? (
          <Sortable
            label={status.name}
            order={cards.map((c) => c.id)}
            names={(key) => byId.get(key)?.title ?? key}
            onReorder={(order) => {
              const moved = movedIn(
                cards.map((c) => c.id),
                order,
              );
              if (moved) return onMove(moved, status.id, beforeIn(order, moved));
            }}
          >
            {(key) => {
              const card = byId.get(key);
              return (
                card && (
                  <div data-card={key} {...stylex.props(laidOnce)}>
                    <MenuCard {...cardProps(p, card)} sortable laid />
                  </div>
                )
              );
            }}
          </Sortable>
        ) : (
          <ul {...stylex.props(styles.list)} aria-label={status.name}>
            {cards.map((card) => (
              <li key={card.id} data-card={card.id} {...stylex.props(laidOnce)}>
                <MenuCard {...cardProps(p, card)} laid />
              </li>
            ))}
          </ul>
        )}
      </div>
    </Section>
  );
}
