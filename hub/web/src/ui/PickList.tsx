import * as stylex from '@stylexjs/stylex';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandList,
} from '@ui-sdk/react/command';
import { PopoverTrigger } from '@ui-sdk/react/popover';
import { Toggle } from '@ui-sdk/react/toggle';
import { Popover, PopoverContent } from 'liquid-glass-ui-sdk';
import { useState, type ReactNode } from 'react';
import { useWide } from '../lib/useMedia';
import { colors, font, media, radius, space, text } from '../theme/tokens.stylex';
import { Pressable } from './Button';
import { Dialog, Sheet } from './Dialog';
import { Icon } from './Icon';
import { Kbd } from './text';

// A searchable list of choices behind a trigger, as Linear's property pickers: a glass popover on a desktop, a sheet
// with large rows on a phone. Without a trigger (`face`) it opens only through `open`, as a dialog or a sheet, for a
// keyboard shortcut or a menu that asks for it.

export interface PickOption {
  value: string;
  label: string;
  icon?: ReactNode;
  hint?: string;
  group?: string; // options of a group sit together under its name
  keywords?: string[];
}

const CREATE = '\u0000create';
const lit = ':is([data-highlighted])';

const styles = stylex.create({
  // the triggers: a chip (a row of properties), a row (a property rail) or bare (a mark on a card)
  // a capsule, as Linear's property chips: filled grey, no frame
  chip: {
    appearance: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    flexShrink: 0,
    gap: space.xs,
    minWidth: 0,
    maxWidth: '100%',
    minHeight: { default: 28, [media.coarse]: 36 },
    paddingInline: { default: space.sm, [media.coarse]: space.lg },
    borderRadius: radius.pill,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: { default: 'transparent', ':hover': colors.line2 },
    backgroundColor: { default: colors.idleSoft, ':hover': colors.hover },
    color: colors.fg,
    fontFamily: 'inherit',
    fontSize: text.sm,
    fontWeight: 500,
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.accent}` },
    outlineOffset: 1,
  },
  chipOn: { borderColor: { default: colors.accentLine, ':hover': colors.accent }, backgroundColor: colors.accentSoft },
  // a face that only shows its value (a board's viewer)
  still: { cursor: 'default', borderColor: 'transparent', backgroundColor: { default: null, ':hover': null } },
  row: {
    appearance: 'none',
    display: 'flex',
    alignItems: 'center',
    gap: space.sm,
    width: '100%',
    minWidth: 0,
    minHeight: { default: 32, [media.coarse]: 44 },
    paddingInline: space.sm,
    borderWidth: 0,
    borderRadius: radius.md,
    backgroundColor: { default: 'transparent', ':hover': colors.hover },
    color: colors.fg,
    fontFamily: 'inherit',
    fontSize: text.sm,
    fontWeight: 500,
    textAlign: 'start',
    cursor: 'pointer',
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.accent}` },
  },
  bare: {
    appearance: 'none',
    display: 'inline-grid',
    placeItems: 'center',
    minWidth: { default: 22, [media.coarse]: 32 },
    minHeight: { default: 22, [media.coarse]: 32 },
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.sm,
    backgroundColor: { default: 'transparent', ':hover': colors.hover },
    color: colors.fg,
    cursor: 'pointer',
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.accent}` },
  },
  search: {
    display: 'flex',
    alignItems: 'center',
    gap: space.sm,
    paddingInline: space.sm,
    paddingBlockEnd: space.xs,
    marginBlockEnd: space.xxs,
    borderBottomWidth: 1,
    borderBottomStyle: 'solid',
    borderBottomColor: colors.line,
    color: colors.faint,
  },
  input: {
    flexGrow: 1,
    minWidth: 0,
    minHeight: { default: 30, [media.coarse]: 40 },
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.fg,
    fontFamily: 'inherit',
    // 16 px on a phone, so iOS doesn't zoom into the field
    fontSize: text.body,
    outline: 'none',
    '::placeholder': { color: colors.faint },
  },
  // the dialog sizes to its content: the rows shrink to it instead (their labels cut off with an ellipsis)
  root: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', minWidth: 0 },
  list: { maxHeight: { default: 320, [media.nav]: 'none' }, minWidth: 0, overflowY: 'auto', overscrollBehavior: 'contain' },
  group: {
    paddingBlockStart: space.sm,
    paddingBlockEnd: space.xxs,
    paddingInline: space.sm,
    fontSize: text.xxs,
    fontWeight: 600,
    color: colors.faint,
  },
  item: {
    display: 'flex',
    alignItems: 'center',
    gap: space.sm,
    minHeight: { default: 32, [media.coarse]: 48 },
    paddingInline: space.sm,
    borderRadius: radius.sm,
    fontSize: { default: text.sm, [media.coarse]: text.body },
    color: colors.fg,
    backgroundColor: { default: 'transparent', [lit]: colors.hover },
    cursor: 'pointer',
    userSelect: 'none',
  },
  icon: { display: 'inline-grid', placeItems: 'center', width: 18, flexShrink: 0 },
  label: { flexGrow: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  hint: { flexShrink: 0, fontFamily: font.mono, fontSize: text.xs, color: colors.faint },
  // a key's hint (S, 1 to 0) where a finger is the pointer has no keyboard to press it on
  keysOnly: { display: { default: 'inline-flex', [media.coarse]: 'none' } },
  check: { display: 'flex', flexShrink: 0, color: colors.accent },
  box: {
    display: 'inline-grid',
    placeItems: 'center',
    width: 16,
    height: 16,
    flexShrink: 0,
    borderRadius: radius.xs,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.control,
    color: colors.accentFg,
  },
  boxOn: { borderColor: colors.accent, backgroundColor: colors.accent },
  hidden: { position: 'absolute', width: 1, height: 1, overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap' },
  empty: {
    display: { default: 'none', ':is([data-empty])': 'block' },
    paddingBlock: space.md,
    paddingInline: space.sm,
    fontSize: text.sm,
    color: colors.faint,
  },
});

// the kit's glass card, tighter than its default padding: a list, not a note
const POP = { padding: 6, width: 'min(300px, calc(100vw - 24px))' };

interface PickListProps {
  label: string; // what it picks: the search's and the dialog's name ("Status")
  options: PickOption[];
  selected: string[];
  onPick: (value: string) => unknown;
  multi?: boolean; // stays open; each pick toggles
  onCreate?: (text: string) => unknown; // offers “Create …” for what is typed
  placeholder?: string;
  face?: ReactNode; // the trigger's content; without it the list opens through `open` alone
  faceLabel?: string; // the trigger's name ("Status: Working")
  look?: 'chip' | 'row' | 'bare';
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  top?: ReactNode; // above the options (a date field)
  head?: ReactNode; // above the search (what the command bar acts on: "2 issues")
  keyHint?: string; // the key that opens it, at the search's end ("S")
  roomy?: boolean; // a wide dialog, for long rows (the command bar)
  readOnly?: boolean; // the face alone, with nothing to pick
}

/** The option a digit picks while nothing is typed: the one whose hint is that digit (Linear's 1–9, 0). */
function digitPick(options: Pick<PickOption, 'value' | 'hint'>[], query: string, key: string): string | null {
  if (query !== '' || !/^\d$/.test(key)) return null;
  return options.find((o) => o.hint === key)?.value ?? null;
}

/** The shortcut hints of a menu's first ten options: 1 to 9, then 0. */
export const digitHint = (i: number) => (i < 9 ? String(i + 1) : i === 9 ? '0' : undefined);

/** One pick (or several, `multi`) from a searchable list: arrows move, Enter picks, Escape closes. */
export function PickList(p: PickListProps) {
  const wide = useWide();
  const [own, setOwn] = useState(false);
  const open = p.open ?? own;
  const setOpen = (o: boolean) => {
    setOwn(o);
    p.onOpenChange?.(o);
  };
  const look = styles[p.look ?? 'chip'];
  if (p.readOnly)
    return p.face === undefined ? null : (
      <span {...stylex.props(look, styles.still)} title={p.faceLabel ?? p.label}>
        {p.face}
      </span>
    );
  const body = (
    <Choices
      {...p}
      onDone={() => {
        setOpen(false);
      }}
    />
  );
  if (wide && p.face !== undefined)
    return (
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger {...stylex.props(look)} aria-label={p.faceLabel ?? p.label}>
          {p.face}
        </PopoverTrigger>
        <PopoverContent align="start" style={POP} aria-label={p.label}>
          {body}
        </PopoverContent>
      </Popover>
    );
  return (
    <>
      {p.face !== undefined && (
        <Pressable
          look={look}
          label={p.faceLabel ?? p.label}
          onClick={() => {
            setOpen(true);
          }}
        >
          {p.face}
        </Pressable>
      )}
      {wide ? (
        <Dialog
          open={open}
          onClose={() => {
            setOpen(false);
          }}
          title={p.label}
          wide={p.roomy ? 'form' : undefined}
        >
          {body}
        </Dialog>
      ) : (
        <Sheet open={open} onOpenChange={setOpen} label={p.label} snapPoints={[0.62, 1]}>
          {body}
        </Sheet>
      )}
    </>
  );
}

/** A chip that is a switch (Also in Linear), drawn like the pickers' chips beside it. */
export function ToggleChip({ on, onToggle, children }: { on: boolean; onToggle: (on: boolean) => void; children: ReactNode }) {
  return (
    <Toggle pressed={on} onPressedChange={onToggle} {...stylex.props(styles.chip, on && styles.chipOn)}>
      {children}
    </Toggle>
  );
}

function Choices({
  label,
  options,
  selected,
  onPick,
  multi,
  onCreate,
  placeholder,
  top,
  head,
  keyHint,
  onDone,
}: PickListProps & { onDone: () => void }) {
  const [query, setQuery] = useState('');
  const q = query.trim();
  const creating = !!onCreate && !!q && !options.some((o) => o.label.toLowerCase() === q.toLowerCase());
  const groups: { name: string; options: PickOption[] }[] = [];
  for (const o of options) {
    const last = groups.at(-1);
    if (last?.name === (o.group ?? '')) last.options.push(o);
    else groups.push({ name: o.group ?? '', options: [o] });
  }
  const item = (o: PickOption) => {
    const on = selected.includes(o.value);
    return (
      <CommandItem key={o.value} value={o.value} label={o.label} keywords={o.keywords} {...stylex.props(styles.item)}>
        {multi && (
          <span {...stylex.props(styles.box, on && styles.boxOn)} aria-hidden>
            {on && <Icon name="check" size={12} />}
          </span>
        )}
        {o.icon !== undefined && (
          <span {...stylex.props(styles.icon)} aria-hidden>
            {o.icon}
          </span>
        )}
        <span {...stylex.props(styles.label)}>{o.label}</span>
        {on && <span {...stylex.props(styles.hidden)}>, selected</span>}
        {o.hint && <span {...stylex.props(styles.hint, /^\d$/.test(o.hint) && styles.keysOnly)}>{o.hint}</span>}
        {on && !multi && (
          <span {...stylex.props(styles.check)} aria-hidden>
            <Icon name="check" size={15} />
          </span>
        )}
      </CommandItem>
    );
  };
  const pick = (v: string) => {
    if (!multi) onDone();
    return onPick(v);
  };
  return (
    <Command
      {...stylex.props(styles.root)}
      query={query}
      onQueryChange={setQuery}
      defaultValue={multi ? undefined : selected[0]}
      onAction={(v) => {
        if (v === CREATE) {
          setQuery('');
          return onCreate?.(q);
        }
        return pick(v);
      }}
    >
      {head}
      <div {...stylex.props(styles.search)}>
        <Icon name="search" size={15} />
        <CommandInput
          {...stylex.props(styles.input)}
          aria-label={label}
          placeholder={placeholder ?? `${label}…`}
          onKeyDown={(e) => {
            if (e.metaKey || e.ctrlKey || e.altKey) return;
            const v = digitPick(options, query, e.key);
            if (v === null) return;
            e.preventDefault();
            void pick(v);
          }}
        />
        {keyHint && (
          <span {...stylex.props(styles.keysOnly)}>
            <Kbd>{keyHint}</Kbd>
          </span>
        )}
      </div>
      {top}
      <CommandEmpty {...stylex.props(styles.empty)}>{onCreate ? 'Type a name to create it' : 'Nothing matches'}</CommandEmpty>
      <CommandList {...stylex.props(styles.list)}>
        {groups.map((g) =>
          g.name ? (
            <CommandGroup key={g.name}>
              <CommandGroupLabel {...stylex.props(styles.group)}>{g.name}</CommandGroupLabel>
              {g.options.map(item)}
            </CommandGroup>
          ) : (
            g.options.map(item)
          ),
        )}
        {creating && (
          <CommandItem value={CREATE} label={q} {...stylex.props(styles.item)}>
            <span {...stylex.props(styles.icon)}>
              <Icon name="plus" size={15} />
            </span>
            <span {...stylex.props(styles.label)}>Create “{q}”</span>
          </CommandItem>
        )}
      </CommandList>
    </Command>
  );
}
