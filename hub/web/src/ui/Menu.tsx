import * as stylex from '@stylexjs/stylex';
import {
  Menu,
  MenuContent,
  MenuContextTrigger,
  MenuItem,
  MenuItemIcon,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from 'liquid-glass-ui-sdk';
import type { ReactNode } from 'react';
import { colors, text } from '../theme/tokens.stylex';
import { Hint, look } from './Button';
import { Icon } from './Icon';

const styles = stylex.create({
  area: { display: 'block', minWidth: 0 },
  // a long pick gives way to an ellipsis in a narrow row, never pushing the row's other controls out
  pickLabel: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  // narrow enough that the menu never squeezes its check mark to make room
  option: { display: 'grid', gap: 1, minWidth: 0, maxWidth: 'min(240px, calc(100vw - 150px))', paddingBlock: 6 },
  optionHint: { fontSize: text.xs, color: colors.muted, overflowWrap: 'anywhere' },
});

const SHRINKS = { minWidth: 0, maxWidth: '100%' };

// inline, as the kit's trigger reset and the button's own radius would otherwise decide it by stylesheet order
const roundLook = (label: string) => {
  const button = look({ label, iconOnly: true });
  return { ...button, style: { ...button.style, borderRadius: '50%' } };
};

export interface MenuEntry {
  label: string;
  icon?: string;
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => unknown;
}

/** One choice from a list, behind a button that names what it picks; the kit's menu grows out of the button. */
export function PickMenu<V extends string>({
  label,
  icon,
  value,
  options,
  onChange,
}: {
  label: string;
  icon?: string; // none: the words alone, where a row is short of room
  value: V;
  options: { value: V; label: string; hint?: string }[]; // hint: a second, smaller line
  onChange: (v: V) => void;
}) {
  const current = options.find((o) => o.value === value);
  return (
    <Menu>
      <Hint
        tip={current && current.label !== label ? `${label}: ${current.label}` : label}
        names={false}
        render={<MenuTrigger variant="tinted" size="sm" style={SHRINKS} />}
      >
        {icon && <Icon name={icon} size={16} />}
        <span {...stylex.props(styles.pickLabel)}>{label}</span>
      </Hint>
      <MenuContent align="end">
        <MenuRadioGroup value={value} onValueChange={onChange}>
          {options.map((o) => (
            <MenuRadioItem key={o.value} value={o.value} closeOnSelect>
              {o.hint ? (
                <span {...stylex.props(styles.option)}>
                  <span>{o.label}</span>
                  <span {...stylex.props(styles.optionHint)}>{o.hint}</span>
                </span>
              ) : (
                o.label
              )}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuContent>
    </Menu>
  );
}

/** A row's or page's other actions behind ⋯. */
export function MoreMenu({
  label,
  entries,
  icon = 'more',
  round,
}: {
  label: string;
  entries: MenuEntry[];
  icon?: string;
  round?: boolean; // a grey circle, as the buttons beside it in a sheet's bar
}) {
  return (
    <Menu>
      {/* no tooltip: the agent bridge would read it as a second component of the same name */}
      {/* round: the kit's own look off ('none'), the hub's grey button look on, as a circle */}
      <MenuTrigger {...(round ? { variant: 'none', ...roundLook(label) } : { variant: 'plain', size: 'sm' })} aria-label={label}>
        <Icon name={icon} size={16} />
      </MenuTrigger>
      <MenuContent align="end">{menuItems(entries)}</MenuContent>
    </Menu>
  );
}

/** What a long press or right-click on `children` offers: the kit's menu grows from the press. Keyboard users reach
 * the same entries through a MoreMenu beside it. */
export function ContextMenu({ entries, children }: { entries: MenuEntry[]; children: ReactNode }) {
  return (
    <Menu>
      <MenuContextTrigger {...stylex.props(styles.area)}>{children}</MenuContextTrigger>
      <MenuContent>{menuItems(entries)}</MenuContent>
    </Menu>
  );
}

/** The entries as the kit's menu items (for a menu that holds more than them). */
export const menuItems = (entries: MenuEntry[]) =>
  entries.map((e) => (
    <MenuItem
      key={e.label}
      disabled={e.disabled}
      destructive={e.danger}
      // fire and forget: a returned promise would keep the menu open until it settles
      onSelect={() => {
        void e.onSelect();
      }}
    >
      {e.label}
      {e.hint && <span>{e.hint}</span>}
      {e.icon && (
        <MenuItemIcon>
          <Icon name={e.icon} size={16} />
        </MenuItemIcon>
      )}
    </MenuItem>
  ));
