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
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { colors, motion, radius, space } from '../theme/tokens.stylex';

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
    // a card out of view is not laid out or painted: a scroll down a long board draws only what comes in
    contentVisibility: 'auto',
    containIntrinsicSize: `auto ${CARD}px`,
  },
  // room for the cards not drawn yet, so the column is its whole height from the start
  rest: (height: number) => ({ height, flexShrink: 0 }),
});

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
  const rest = useRef<HTMLDivElement>(null);
  const latest = useRef(cards);
  useEffect(() => {
    latest.current = cards;
  });
  const more = cards.length - shown;
  // the room left for the undrawn cards, nearing the view, draws the next of them
  useEffect(() => {
    const el = rest.current;
    if (!el || more <= 0) return;
    const near = new IntersectionObserver(
      (seen) => {
        if (seen.some((s) => s.isIntersecting)) setShown((n) => n + MORE);
      },
      { rootMargin: '1500px 0px' },
    );
    near.observe(el);
    return () => {
      near.disconnect();
    };
  }, [shown, more]);
  // j, k or a link naming an undrawn card draws it and the ones before it
  useEffect(() => {
    const onReveal = (e: Event) => {
      const at = latest.current.indexOf((e as CustomEvent<string>).detail);
      if (at < 0) return;
      e.preventDefault();
      setShown((n) => Math.max(n, at + MORE));
    };
    window.addEventListener('reveal-row', onReveal);
    return () => {
      window.removeEventListener('reveal-row', onReveal);
    };
  }, []);
  return (
    <parts.Column value={id} aria-label={label} {...stylex.props(styles.column)}>
      {(more > 0 ? cards.slice(0, shown) : cards).map((key) => (
        <parts.Card key={key} value={key} data-card={key} data-flip={key} {...stylex.props(styles.card)}>
          {children(key)}
        </parts.Card>
      ))}
      {more > 0 && <div ref={rest} aria-hidden {...stylex.props(styles.rest(more * CARD))} />}
    </parts.Column>
  );
}
