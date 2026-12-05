import * as stylex from '@stylexjs/stylex';
import {
  createChange,
  createTransfer,
  definePrimitive,
  type ChangeDetails,
  type TransferDraft,
  type TransferLists,
} from '@ui-sdk/core';
import { createParts } from '@ui-sdk/react/primitive';
import { startTransition, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { colors, motion, radius, space } from '../theme/tokens.stylex';
import { useRevealRow } from './VirtualRows';

// a long column draws its first cards, and more as the page nears its end: a card's height until it is drawn
const CARD = 110;
const FIRST = 40;
const MORE = 60;

// Cards in columns, moved between and within them by dragging a card, or from the keyboard: Space picks the focused
// card up, Up and Down place it, Left and Right change column, Space drops it and Escape puts it back. UI SDK's
// createTransfer; Enter is left to the card (it opens it) unless one is picked up.

interface BoardOptions {
  value?: TransferLists;
  defaultValue?: TransferLists;
  onValueChange?: (value: TransferLists, details: ChangeDetails & { key?: string; to?: string; index?: number }) => void;
  columns?: string[];
  names?: (key: string) => string | undefined;
  columnNames?: (column: string) => string | undefined;
}

const board = definePrimitive({
  name: 'board',
  options: {
    value: 'value',
    defaultValue: 'value',
    onValueChange: 'callback',
    columns: 'list',
    names: 'value',
    columnNames: 'value',
  },
  controlled: ['value'],
  state: (options: BoardOptions) => ({
    value: options.value ?? options.defaultValue ?? {},
    moving: null as TransferDraft | null,
  }),
  sync: (options) => (options.value === undefined ? {} : { value: options.value }),
  api: (context) => {
    const change = createChange(context);
    const transfer = createTransfer(context, {
      key: 'value',
      draft: 'moving',
      set: (value, details) => change('value', value, details),
      order: () => context.options().columns ?? Object.keys(context.store.get().value),
      label: (key) => context.options().names?.(key),
      listLabel: (column) => context.options().columnNames?.(column),
    });
    const holding = () => context.store.get().moving !== null;
    return { transfer, holding };
  },
  slots: (slot) => ({
    root: slot<object, { lists: TransferLists }>({
      state: (state) => ({ lists: state.moving?.lists ?? state.value }),
    }),
    column: slot<{ value: string }>({
      role: 'list',
      props: { value: 'string' },
      bind: (el, part) => part.api.transfer.bindList(el, part.key),
    }),
    card: slot<{ value: string }>({
      role: 'listitem',
      props: { value: 'string' },
      press: { none: 'Space picks the card up in keydown; a drag starts once the pointer moves.' },
      keys: ['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Escape'],
      attrs: (state, part) => ({
        'data-lifted': state.moving && !state.moving.pointer && state.moving.key === part.key ? '' : undefined,
      }),
      on: {
        keydown: (event, { api, key }) => {
          if (event.key === 'Enter' && !api.holding()) return;
          api.transfer.keydown(event, key);
        },
        pointerdown: (event, { api, key }) => {
          api.transfer.pointerdown(event, key);
        },
      },
      bind: (el, part) => part.api.transfer.bindItem(el, part.key),
    }),
  }),
});

const parts = createParts(board, { root: 'div', column: 'div', card: 'div' });

const styles = stylex.create({
  // the caller's layout holds the columns
  root: { display: 'contents' },
  // the column fills its height, so a card dropped below the last one lands in it
  column: { display: 'grid', alignContent: 'start', gap: space.sm, minHeight: 120, flexGrow: 1 },
  card: {
    position: 'relative',
    minWidth: 0,
    borderRadius: radius.lg,
    touchAction: 'manipulation',
    // where the dragged copy would land: the card itself, faded on a dashed edge
    opacity: { default: 1, ':is([data-dragging])': 0.35 },
    outline: {
      default: null,
      ':is([data-lifted])': `2px solid ${colors.accent}`,
      ':is([data-dragging])': `1px dashed ${colors.line2}`,
    },
    outlineOffset: 2,
    transitionProperty: 'opacity',
    transitionDuration: { default: '120ms', [motion.still]: '0s' },
  },
  // room for the cards not drawn yet, so the column is its whole height from the start
  rest: (height: number) => ({ height, flexShrink: 0 }),
  // a card out of view is not laid out or painted, once it was laid out at its own height (see useLaidOnce)
  laidOnce: {
    contentVisibility: { default: 'visible', ':is([data-laid])': 'auto' },
    containIntrinsicSize: `auto ${CARD}px`,
  },
  // a card out of view is not laid out or painted, from the start; laid out once while the page is idle
  // (see useLaidWhenIdle)
  laidWhenIdle: {
    contentVisibility: { default: 'auto', ':is([data-laying])': 'visible' },
    containIntrinsicSize: `auto ${CARD}px`,
  },
});

/** The look for a card under `useLaidOnce`. */
export const laidOnce = styles.laidOnce;

/** The look for a card under `useLaidWhenIdle`. */
export const laidWhenIdle = styles.laidWhenIdle;

/**
 * Marks the `[data-card]`s under `root` laid out (data-laid) two frames after they come: a card out of view then
 * skips its layout and paint and keeps the height it was drawn at. Skipped from the start, it stands at a guess until
 * it is scrolled to and then grows, resizing the page under the scroll, which has the kit draw every first press
 * over again. Worth it where all of a list comes at once (a phone's column); the desktop's columns, drawn in batches
 * of every column at once, use useLaidWhenIdle, as laying a batch out stalls a fast scroll.
 */
export function useLaidOnce(root: RefObject<HTMLElement | null>) {
  useEffect(() => {
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        for (const card of root.current?.querySelectorAll<HTMLElement>('[data-card]:not([data-laid])') ?? [])
          card.dataset.laid = '';
      });
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  });
}

// cards laid out a frame
const LAY = 6;
// a scroll this recent puts it off: the page then grows only while it is still
const SCROLLED_MS = 300;

// Safari has no requestIdleCallback
const idleCallbacks = typeof requestIdleCallback === 'function';
const whenIdle = (run: () => void): number => (idleCallbacks ? requestIdleCallback(run) : window.setTimeout(run, 100));
const cancelIdle = (id: number) => {
  if (idleCallbacks) cancelIdleCallback(id);
  else window.clearTimeout(id);
};

// One queue for the whole page: the roots with cards to lay out, the cards waiting, and those drawn whole this frame.
const roots = new Set<RefObject<HTMLElement | null>>();
let idle = 0;
let frame = 0;
let waiting: HTMLElement[] = [];
let laying: HTMLElement[] = [];
let scrolled = -Infinity;
const onScroll = () => {
  scrolled = performance.now();
};
const scrolling = () => performance.now() - scrolled < SCROLLED_MS;

// Starts laying out once the page is idle and not scrolling.
function start() {
  idle = whenIdle(() => {
    idle = 0;
    if (scrolling()) start();
    else frame = requestAnimationFrame(lay);
  });
}

// The cards not laid out yet, row by row across the columns: the ones a scroll down reaches first.
function queue(): HTMLElement[] {
  const columns = new Map<Element | null, HTMLElement[]>();
  const seen = new Set<HTMLElement>(); // a root may hold another
  for (const root of roots) {
    for (const card of root.current?.querySelectorAll<HTMLElement>('[data-card]:not([data-laid])') ?? []) {
      if (seen.has(card)) continue;
      seen.add(card);
      const column = columns.get(card.parentElement) ?? [];
      column.push(card);
      columns.set(card.parentElement, column);
    }
  }
  const out: HTMLElement[] = [];
  for (let row = 0; ; row++) {
    const cards = [...columns.values()].flatMap((column) => column[row] ?? []);
    if (!cards.length) return out;
    out.push(...cards);
  }
}

// Each frame: the cards drawn whole last frame keep their height and are skipped again, and the next few are drawn.
function lay() {
  frame = 0;
  for (const card of laying) {
    delete card.dataset.laying;
    card.dataset.laid = '';
  }
  laying = [];
  if (!waiting.length) waiting = queue();
  if (!waiting.length) return;
  if (scrolling()) {
    start();
    return;
  }
  laying = waiting.splice(0, LAY).filter((card) => card.isConnected);
  for (const card of laying) card.dataset.laying = '';
  frame = requestAnimationFrame(lay);
}

/**
 * Lays the `[data-card]`s under `root` out while the page is idle and still, a few a frame, frame after frame so the
 * page grows as one change: each card is drawn whole for a frame (data-laying), then skipped out of view again at the
 * height it was drawn at (data-laid). Left at a guess, a card grows once it is scrolled to, resizing the page under the
 * scroll a row of cards at a time, and on every resize the kit asks each press on the page what is behind it.
 */
export function useLaidWhenIdle(root: RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!roots.size) addEventListener('scroll', onScroll, { capture: true, passive: true });
    roots.add(root);
    if (!idle && !frame) start();
    return () => {
      roots.delete(root);
      if (roots.size) return;
      removeEventListener('scroll', onScroll, { capture: true });
      cancelIdle(idle);
      cancelAnimationFrame(frame);
      idle = 0;
      frame = 0;
      scrolled = -Infinity; // no longer listened for: the next board starts from no scroll
      for (const card of laying) delete card.dataset.laying;
      laying = [];
      waiting = [];
    };
  });
}

/** The columns, each `column(id, cards)` drawn by the caller around `BoardColumn`; a drop reports the card, its new
 * column and the card it now sits before (null: last). */
export function Board({
  lists,
  columns,
  names,
  columnNames,
  onMove,
  children,
}: {
  lists: TransferLists;
  columns: string[];
  names: (key: string) => string;
  columnNames: (column: string) => string;
  onMove: (card: string, column: string, before: string | null) => unknown;
  children: (lists: TransferLists) => ReactNode;
}) {
  return (
    <parts.Root
      value={lists}
      columns={columns}
      names={names}
      columnNames={columnNames}
      onValueChange={(next, details) => {
        const { key, to, index } = details;
        if (key === undefined || to === undefined || index === undefined) return;
        void onMove(key, to, next[to]?.[index + 1] ?? null);
      }}
      {...stylex.props(styles.root)}
    >
      {({ lists: shown }) => children(shown)}
    </parts.Root>
  );
}

/** One column's cards (put inside Board's children); `children` draws each. */
export function BoardColumn({
  id,
  label,
  cards,
  children,
}: {
  id: string;
  label: string;
  cards: string[];
  children: (key: string) => ReactNode;
}) {
  const [shown, setShown] = useState(FIRST);
  const column = useRef<HTMLDivElement>(null);
  useLaidWhenIdle(column);
  const rest = useRef<HTMLDivElement>(null);
  const more = cards.length - shown;
  // the room left for the undrawn cards, nearing the view, draws the next of them, a slice at a time between frames
  useEffect(() => {
    const el = rest.current;
    if (!el || more <= 0) return;
    const near = new IntersectionObserver(
      (seen) => {
        if (!seen.some((s) => s.isIntersecting)) return;
        startTransition(() => {
          setShown((n) => n + MORE);
        });
      },
      { rootMargin: '1500px 0px' },
    );
    near.observe(el);
    return () => {
      near.disconnect();
    };
  }, [shown, more]);
  // j, k or a link naming an undrawn card draws it and the ones before it
  useRevealRow((key) => {
    const at = cards.indexOf(key);
    if (at < shown) return false;
    setShown(at + MORE);
    return true;
  });
  return (
    <parts.Column ref={column} value={id} aria-label={label} {...stylex.props(styles.column)}>
      {(more > 0 ? cards.slice(0, shown) : cards).map((key) => (
        <parts.Card key={key} value={key} data-card={key} data-flip={key} {...stylex.props(styles.card, styles.laidWhenIdle)}>
          {children(key)}
        </parts.Card>
      ))}
      {more > 0 && <div ref={rest} aria-hidden {...stylex.props(styles.rest(more * CARD))} />}
    </parts.Column>
  );
}
