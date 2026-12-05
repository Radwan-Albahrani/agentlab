import * as stylex from '@stylexjs/stylex';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandGroupLabel,
  CommandItem,
  CommandList,
  createCommandController,
  type CommandData,
  type CommandDataItem,
} from '@ui-sdk/react/command';
import { createInputController } from '@ui-sdk/react/input';
import { ExpandingSearch, Glass, SearchField } from 'liquid-glass-ui-sdk';
import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { hueTheme } from '../theme/hues';
import { colors, font, radius, space, text } from '../theme/tokens.stylex';
import { useChromeAway, useVisible } from './viewport';

export interface SearchEntry {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon: ReactNode;
  hue?: string; // an agent's colour around the icon
}

const styles = stylex.create({
  // the phone's foot row: the tab bar, then the search circle that stretches across the row once open
  foot: {
    position: 'fixed',
    zIndex: 30,
    insetInline: 14,
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    pointerEvents: 'none',
  },
  tabs: { flexShrink: 0, minWidth: 0, pointerEvents: 'auto' },
  // out of the way of a keyboard or a sheet: slid under the screen's foot
  away: {
    visibility: 'hidden',
    opacity: 0,
    transform: 'translateY(24px)',
    transitionProperty: 'opacity, transform, visibility',
    transitionDuration: '160ms',
  },
  back: { transitionProperty: 'opacity, transform', transitionDuration: '200ms' },
  desk: { position: 'relative', width: 260, pointerEvents: 'auto' },
  // the results float as one glass card: above the phone's field (the kit docks them there), under the toolbar's
  panelDesk: {
    position: 'absolute',
    zIndex: 29,
    right: 0,
    top: 'calc(100% + 8px)',
    width: 'min(420px, calc(100vw - 32px))',
  },
  hidden: { display: 'none' },
  list: { maxHeight: 'min(60dvh, 460px)', overflowY: 'auto', overscrollBehavior: 'contain', padding: space.xs },
  // the room between the top bar and the field, set from the visual viewport
  listPhone: { maxHeight: 'var(--room)' },
  group: {
    paddingBlockStart: space.md,
    paddingBlockEnd: space.xxs,
    paddingInline: space.md,
    fontSize: text.xxs,
    fontWeight: 600,
    color: colors.muted,
  },
  item: {
    display: 'flex',
    alignItems: 'center',
    gap: space.lg,
    minHeight: 44,
    paddingInline: space.md,
    borderRadius: radius.lg,
    color: colors.fg,
    cursor: 'pointer',
    userSelect: 'none',
    backgroundColor: { default: 'transparent', ':is([data-highlighted])': colors.accentSoft },
  },
  icon: {
    width: 28,
    height: 28,
    flexShrink: 0,
    display: 'grid',
    placeItems: 'center',
    borderRadius: radius.sm,
    backgroundColor: colors.sunk,
    color: colors.muted,
  },
  label: { flex: '1', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 500 },
  hint: { fontFamily: font.mono, fontSize: text.xs, color: colors.muted, whiteSpace: 'nowrap' },
  empty: {
    display: { default: 'none', ':is([data-empty])': 'block' },
    paddingBlock: space.xxl,
    textAlign: 'center',
    color: colors.muted,
  },
});

// the kit's glass takes its shape from its host
const CARD = { borderRadius: 24 };

const keepFocus = (e: { preventDefault: () => void }) => {
  e.preventDefault();
};

const toItem = (e: SearchEntry): CommandDataItem => ({ value: e.id, label: e.label });

// the phone's top bar: the results stop under it
const TOP_BAR = 'env(safe-area-inset-top) + 60px';

// no form history, corrections or capitals under a search for pages
const PLAIN_TYPING = {
  autoComplete: 'off',
  autoCorrect: 'off',
  autoCapitalize: 'off',
  spellCheck: false,
  enterKeyHint: 'go',
} as const;

/** Groups in order of first appearance, so the list never repeats a heading. */
function byGroup(entries: SearchEntry[]): CommandData {
  const groups = new Map<string, CommandDataItem[]>();
  for (const e of entries) groups.set(e.group, [...(groups.get(e.group) ?? []), toItem(e)]);
  return [...groups].map(([label, items]) => ({ type: 'group', label, items }));
}

/**
 * Search over pages, agents and actions: type to rank them, arrows to move, Enter to run, Esc to close. On a phone
 * the field is the kit's search circle at the foot, which stretches into a field; on a wide screen, the toolbar's
 * field. UI SDK's command list ranks and runs; the field drives it. `focusOn` is bumped (Ctrl+K) to focus the field.
 */
export function Search<E extends SearchEntry>({
  entries,
  rank,
  onRun,
  phone,
  focusOn,
  tabs,
  onQuery,
}: {
  entries: E[];
  rank: (entries: E[], query: string) => E[];
  onRun: (entry: E) => void;
  phone: boolean;
  focusOn: number;
  tabs?: ReactNode; // the phone's tab bar, before the search circle; it steps aside while the field is open
  onQuery?: (query: string) => void; // what is typed, for a search of more than the entries
}) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState<string | null>(null);
  const [command] = useState(createCommandController);
  // the field owns its text: a React value would put old text back when a render lands before the field hears an edit
  const [input] = useState(createInputController);
  const list = useId();
  const box = useRef<HTMLDivElement>(null);
  const covered = useVisible(phone).keyboard;
  const foot = useRef<HTMLDivElement>(null);
  const away = useChromeAway(foot, phone);
  const byId = useMemo(() => new Map(entries.map((e) => [e.id, e])), [entries]);
  const all = useMemo(() => entries.map(toItem), [entries]);
  const grouped = useMemo(() => byGroup(entries), [entries]);
  const shown = query.trim() ? rank(entries, query) : entries;

  useEffect(() => {
    if (!focusOn || phone) return;
    box.current?.querySelector('input')?.focus();
  }, [focusOn, phone]);

  // the caller's ranking scores each command: earlier hits score higher, a miss scores 0 and hides
  const filter = (item: { value: string }, q: string) => {
    const hits = rank(entries, q);
    const at = hits.findIndex((e) => e.id === item.value);
    return at === -1 ? 0 : hits.length - at;
  };
  const close = () => {
    input.clear(); // heard as typing: the query empties with it
    setOpen(false);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const ids = shown.map((s) => s.id);
      const at = highlight ? ids.indexOf(highlight) : -1;
      const next = ids[(at + (e.key === 'ArrowDown' ? 1 : ids.length - 1)) % Math.max(1, ids.length)];
      if (next) command.setValue(next);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      command.run(highlight ?? shown[0]?.id);
    } else if (e.key === 'Escape' && !phone) {
      close();
    }
  };
  const field = {
    ...PLAIN_TYPING,
    role: 'combobox',
    'aria-expanded': open,
    'aria-controls': list,
    'aria-autocomplete': 'list' as const,
    'aria-activedescendant': open && highlight ? `${list}-${highlight}` : undefined,
    controller: input,
    onValueChange: (v: string) => {
      setQuery(v);
      onQuery?.(v);
      setOpen(true);
      command.setQuery(v);
    },
    onKeyDown: onKey,
  };

  const item = (c: CommandDataItem) => {
    const e = byId.get(c.value);
    if (!e) return null;
    return (
      <CommandItem key={e.id} id={`${list}-${e.id}`} value={e.id} label={e.label} {...stylex.props(styles.item)}>
        <span {...stylex.props(hueTheme(e.hue), styles.icon)}>{e.icon}</span>
        <span {...stylex.props(styles.label)}>{e.label}</span>
        {e.hint && <span {...stylex.props(styles.hint)}>{e.hint}</span>}
      </CommandItem>
    );
  };

  // on a phone the kit docks the open field on the keyboard (or Safari's bar) and gives the results the room above it,
  // up to the top bar
  const results = (room?: number) => (
    <div
      // flat: a card of text bends nothing behind it
      data-glisse-refraction="off"
      style={room === undefined ? undefined : ({ '--room': `calc(${room}px - (${TOP_BAR}))` } as CSSProperties)}
      {...stylex.props(!phone && styles.panelDesk, !open && styles.hidden)}
    >
      {/* a press on a result keeps the field's focus, so the field stays open until the result runs */}
      <Glass weight="thick" style={CARD} onPointerDown={keepFocus}>
        <Command
          controller={command}
          items={all}
          emptyItems={grouped}
          filter={filter}
          onValueChange={setHighlight}
          onAction={(id) => {
            const e = byId.get(id);
            if (!e) return;
            close();
            (document.activeElement as HTMLElement | null)?.blur();
            onRun(e);
          }}
        >
          <CommandEmpty {...stylex.props(styles.empty)}>{(s) => `Nothing matches “${s.query}”.`}</CommandEmpty>
          {/* the list's own state.items: the ranked hits, or the groups while nothing is typed */}
          <CommandList id={list} aria-label="Results" {...stylex.props(styles.list, phone && styles.listPhone)}>
            {(s) =>
              s.items.map((entry) =>
                typeof entry !== 'string' && 'type' in entry
                  ? entry.type === 'group' && (
                      <CommandGroup key={entry.label}>
                        <CommandGroupLabel {...stylex.props(styles.group)}>{entry.label}</CommandGroupLabel>
                        {entry.items.map((c) => (typeof c === 'string' ? null : item(c)))}
                      </CommandGroup>
                    )
                  : typeof entry === 'string'
                    ? null
                    : item(entry),
              )
            }
          </CommandList>
        </Command>
      </Glass>
    </div>
  );

  if (phone)
    return (
      <div
        ref={foot}
        // open, the field holds text: no bending (WebKit mirrors the rows behind it into the field)
        data-glisse-refraction={open ? 'off' : undefined}
        data-away={away || undefined}
        style={{ bottom: `calc(max(${covered}px, env(safe-area-inset-bottom)) + 14px)` }}
        {...stylex.props(styles.foot, away ? styles.away : styles.back)}
      >
        {tabs && <div {...stylex.props(styles.tabs, open && styles.hidden)}>{tabs}</div>}
        <ExpandingSearch
          size="lg"
          label="Search"
          placeholder="Pages, agents, chats"
          dock="viewport"
          weight="thick"
          flat
          onExpandedChange={(on) => {
            setOpen(on);
            if (!on) setQuery('');
          }}
          {...field}
        >
          {({ height }) => results(height)}
        </ExpandingSearch>
      </div>
    );
  return (
    <div
      ref={box}
      {...stylex.props(styles.desk)}
      onFocus={() => {
        setOpen(true);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
    >
      <SearchField glass aria-label="Search" placeholder="Search" {...field} />
      {results()}
    </div>
  );
}
