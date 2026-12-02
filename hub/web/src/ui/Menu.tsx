import { Menu, MenuContent, MenuItem, MenuItemIcon, MenuRadioGroup, MenuRadioItem, MenuTrigger } from 'liquid-glass-ui-sdk';
import { Hint } from './Button';
import { Icon } from './Icon';

interface MenuEntry {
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
  icon: string;
  value: V;
  options: { value: V; label: string }[];
  onChange: (v: V) => void;
}) {
  const current = options.find((o) => o.value === value);
  return (
    <Menu>
      <Hint
        tip={current ? `${label}: ${current.label}` : label}
        names={false}
        render={<MenuTrigger variant="tinted" size="sm" />}
      >
        <Icon name={icon} size={16} />
        <span>{label}</span>
      </Hint>
      <MenuContent align="end">
        <MenuRadioGroup value={value} onValueChange={onChange}>
          {options.map((o) => (
            <MenuRadioItem key={o.value} value={o.value} closeOnSelect>
              {o.label}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuContent>
    </Menu>
  );
}

/** A row's or page's other actions behind ⋯. */
export function MoreMenu({ label, entries }: { label: string; entries: MenuEntry[] }) {
  return (
    <Menu>
      {/* no tooltip: the agent bridge would read it as a second component of the same name */}
      <MenuTrigger variant="plain" size="sm" aria-label={label}>
        <Icon name="more" size={16} />
      </MenuTrigger>
      <MenuContent align="end">
        {entries.map((e) => (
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
        ))}
      </MenuContent>
    </Menu>
  );
}
