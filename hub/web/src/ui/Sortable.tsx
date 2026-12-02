import * as stylex from '@stylexjs/stylex';
import { createChange, createReorder, definePrimitive, type ChangeDetails, type ReorderDraft } from '@ui-sdk/core';
import { createParts } from '@ui-sdk/react/primitive';
import { pressRef, usePressRef } from 'liquid-glass-ui-sdk';
import type { ReactNode } from 'react';
import { colors, media, motion, radius, space } from '../theme/tokens.stylex';
import { Icon } from './Icon';

// A list sorted by dragging each item's handle, or from the keyboard: Space on a handle picks its item up, the arrows
// move it, Space drops it and Escape puts it back. UI SDK's createReorder; the handle has the kit's press.

interface SortableOptions {
  value?: string[];
  defaultValue?: string[];
  onValueChange?: (value: string[], details: ChangeDetails<'drag' | 'move-key' | 'imperative'>) => void;
  names?: (key: string) => string | undefined;
}

const sortable = definePrimitive({
  name: 'sortable',
  options: { value: 'list', defaultValue: 'list', onValueChange: 'callback', names: 'value' },
  controlled: ['value'],
  state: (options: SortableOptions) => ({
    value: options.value ?? options.defaultValue ?? [],
    moving: null as ReorderDraft | null,
  }),
  sync: (options) => (options.value === undefined ? {} : { value: options.value }),
  api: (context) => {
    const change = createChange(context);
    const reorder = createReorder(context, {
      slot: 'item',
      key: 'value',
      draft: 'moving',
      set: (value, details) => change('value', value, details),
      label: (key) => context.options().names?.(key),
    });
    return { reorder };
  },
  slots: (slot) => ({
    root: slot<object, { order: string[] }>({
      role: 'list',
      state: (state) => ({ order: state.moving?.order ?? state.value }),
    }),
    item: slot<{ value: string }>({
      role: 'listitem',
      props: { value: 'string' },
      attrs: (state, part) => ({
        'data-grabbed': state.moving?.pointer && state.moving.keys.includes(part.key) ? '' : undefined,
        'data-lifted': state.moving && !state.moving.pointer && state.moving.keys.includes(part.key) ? '' : undefined,
      }),
      bind: (el, part) => part.api.reorder.bind(el, part),
    }),
    handle: slot<{ value: string }>({
      role: 'button',
      focus: 'native',
      props: { value: { kind: 'string', from: 'item', required: true } },
      press: { none: 'Space and Enter pick the item up in keydown; a drag starts on pointerdown.' },
      keys: ['Space', 'Enter', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'Escape'],
      attrs: (state, part) => ({ type: 'button', 'aria-pressed': String(state.moving?.key === part.key) }),
      on: {
        keydown: (event, { api, key }) => {
          api.reorder.keydown(event, key);
        },
        pointerdown: (event, { api, key }) => {
          api.reorder.pointerdown(event, key);
        },
      },
    }),
  }),
});

const parts = createParts(sortable, { root: 'div', item: 'div', handle: 'button' });

const styles = stylex.create({
  list: { display: 'grid', gap: space.md },
  item: {
    position: 'relative',
    minWidth: 0,
    borderRadius: radius.xl,
    transform: {
      default: null,
      ':is([data-grabbed])': 'translate(var(--drag-x, 0), var(--drag-y, 0))',
    },
    zIndex: { default: null, ':is([data-grabbed])': 1 },
    boxShadow: { default: null, ':is([data-grabbed])': colors.popShadow },
    outline: { default: null, ':is([data-lifted])': `2px solid ${colors.accent}` },
    outlineOffset: 2,
    transitionProperty: 'box-shadow',
    transitionDuration: { default: '160ms', [motion.still]: '0s' },
  },
  handle: {
    appearance: 'none',
    display: 'grid',
    placeItems: 'center',
    flexShrink: 0,
    width: { default: 24, [media.coarse]: 36 },
    height: { default: 32, [media.coarse]: 44 },
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.md,
    backgroundColor: { default: 'transparent', ':hover': colors.hover },
    color: colors.faint,
    cursor: { default: 'grab', ':active': 'grabbing' },
    touchAction: 'none',
    userSelect: 'none',
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.accent}` },
    outlineOffset: 1,
  },
});

/** Items in `order` (their keys), each drawn by `children`; a drop reports the new order. names: what each item is
 * called, for what a screen reader hears as it moves. */
export function Sortable({
  label,
  order,
  names,
  onReorder,
  children,
}: {
  label: string;
  order: string[];
  names: (key: string) => string;
  onReorder: (order: string[]) => unknown;
  children: (key: string) => ReactNode;
}) {
  return (
    <parts.Root
      value={order}
      names={names}
      onValueChange={(next) => void onReorder(next)}
      aria-label={label}
      {...stylex.props(styles.list)}
    >
      {({ order: shown }) =>
        shown.map((key) => (
          <parts.Item key={key} value={key} {...stylex.props(styles.item)}>
            {children(key)}
          </parts.Item>
        ))
      }
    </parts.Root>
  );
}

/** The grip an item is dragged by, inside one of Sortable's items. */
export function SortHandle({ item, label }: { item: string; label: string }) {
  const ref = usePressRef<HTMLButtonElement>(pressRef);
  return (
    <parts.Handle ref={ref} value={item} aria-label={label} {...stylex.props(styles.handle)}>
      <Icon name="sort" size={16} />
    </parts.Handle>
  );
}
