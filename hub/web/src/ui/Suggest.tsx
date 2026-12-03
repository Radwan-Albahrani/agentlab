import * as stylex from '@stylexjs/stylex';
import { Command, CommandItem, CommandList } from '@ui-sdk/react/command';
import type { ReactNode } from 'react';
import { colors, font, media, radius, space, text } from '../theme/tokens.stylex';

// Suggestions under the caret of a text field that keeps the focus (an @mention): the field drives it, as a combobox
// whose list this is. UI SDK's command list draws and runs the rows; the caller ranks them.

interface SuggestItem {
  value: string;
  label: string;
  hint?: string;
  icon?: ReactNode;
}

const styles = stylex.create({
  panel: {
    position: 'absolute',
    zIndex: 5,
    width: 'min(280px, calc(100% - 8px))',
    padding: space.xxs,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line2,
    backgroundColor: colors.raised,
    boxShadow: colors.popShadow,
  },
  // held inside the field: near its right edge the list opens leftwards of the caret
  at: (top: number, left: number) => ({ top, insetInlineStart: `min(${left}px, calc(100% - min(280px, 100% - 8px) - 4px))` }),
  above: { transform: 'translateY(-100%)' },
  list: { maxHeight: 240, overflowY: 'auto', overscrollBehavior: 'contain' },
  item: {
    display: 'flex',
    alignItems: 'center',
    gap: space.sm,
    minHeight: { default: 32, [media.coarse]: 44 },
    paddingInline: space.sm,
    borderRadius: radius.sm,
    fontSize: text.sm,
    color: colors.fg,
    backgroundColor: { default: 'transparent', ':is([data-highlighted])': colors.hover },
    cursor: 'pointer',
  },
  icon: { display: 'inline-grid', placeItems: 'center', flexShrink: 0 },
  label: { flexGrow: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  hint: { flexShrink: 0, fontFamily: font.mono, fontSize: text.xs, color: colors.faint },
});

const keepFocus = (e: { preventDefault: () => void }) => {
  e.preventDefault();
};

/** The list, placed at `at` (px from the field's box, which the caller positions relative); `active` is the row the
 * field's arrows highlight. Ids are `${id}-${value}`, for the field's aria-activedescendant. */
export function Suggest({
  id,
  label,
  items,
  active,
  at,
  onActive,
  onPick,
}: {
  id: string;
  label: string;
  items: SuggestItem[];
  active: string | null;
  at: { top: number; left: number; above: boolean };
  onActive: (value: string | null) => void;
  onPick: (value: string) => void;
}) {
  return (
    <div {...stylex.props(styles.panel, styles.at(at.top, at.left), at.above && styles.above)} onPointerDown={keepFocus}>
      <Command filter={false} value={active} onValueChange={onActive} onAction={onPick}>
        <CommandList id={id} aria-label={label} {...stylex.props(styles.list)}>
          {items.map((i) => (
            <CommandItem key={i.value} id={`${id}-${i.value}`} value={i.value} label={i.label} {...stylex.props(styles.item)}>
              {i.icon !== undefined && <span {...stylex.props(styles.icon)}>{i.icon}</span>}
              <span {...stylex.props(styles.label)}>{i.label}</span>
              {i.hint && <span {...stylex.props(styles.hint)}>{i.hint}</span>}
            </CommandItem>
          ))}
        </CommandList>
      </Command>
    </div>
  );
}

const MIRRORED = [
  'boxSizing',
  'width',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'borderTopWidth',
  'borderRightWidth',
  'borderBottomWidth',
  'borderLeftWidth',
  'fontFamily',
  'fontSize',
  'fontWeight',
  'lineHeight',
  'letterSpacing',
  'tabSize',
  'whiteSpace',
  'overflowWrap',
] as const;

/** Where the list for character `index` of a text area goes, in px from the area's box: under that line, or `above`
 * it. Measured in a hidden copy of the field, so call it when an @ starts, never per frame. */
export function caretPoint(area: HTMLTextAreaElement, index: number): { top: number; left: number; above: boolean } {
  const style = getComputedStyle(area);
  const copy = document.createElement('div');
  for (const k of MIRRORED) copy.style[k] = style[k];
  copy.style.position = 'absolute';
  copy.style.visibility = 'hidden';
  copy.style.whiteSpace = 'pre-wrap';
  copy.style.overflowWrap = 'break-word';
  copy.textContent = area.value.slice(0, index);
  const mark = document.createElement('span');
  mark.textContent = '​';
  copy.append(mark);
  document.body.append(copy);
  const line = Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.4;
  const top = mark.offsetTop - area.scrollTop;
  // near the foot of what is in sight (a composer, the keyboard's top) the list opens above the line
  const v = window.visualViewport;
  const foot = v ? v.offsetTop + v.height : window.innerHeight;
  const above = area.getBoundingClientRect().top + top + 260 > foot;
  const point = {
    top: above ? top - 4 : top + line + 4,
    left: Math.max(0, Math.min(mark.offsetLeft, area.clientWidth - 200)),
    above,
  };
  copy.remove();
  return point;
}
