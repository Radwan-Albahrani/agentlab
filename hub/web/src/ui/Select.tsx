import { Select as Root, SelectContent, SelectItem, SelectTrigger } from 'liquid-glass-ui-sdk';

interface SelectOption {
  value: string;
  label: string;
  help?: string; // one line under the label, in the list only
}

/** A dropdown of a few choices (the kit's: its list grows from the trigger on glass); the trigger shows the chosen one. */
export function Select({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: SelectOption[];
  onChange: (v: string) => unknown;
}) {
  return (
    <Root
      items={options}
      value={value || null}
      onValueChange={(v) => {
        if (typeof v === 'string') void onChange(v);
      }}
    >
      <SelectTrigger aria-label={label} />
      <SelectContent>
        {options.map((o) => {
          // the kit draws `description` under the label from v0.2.1; v0.2.0 shows the label alone
          const help = { description: o.help };
          return <SelectItem key={o.value} value={o.value} label={o.label} {...help} />;
        })}
      </SelectContent>
    </Root>
  );
}
