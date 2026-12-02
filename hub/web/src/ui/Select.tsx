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
        {options.map((o) => (
          <SelectItem key={o.value} value={o.value} label={o.label} description={o.help} />
        ))}
      </SelectContent>
    </Root>
  );
}
