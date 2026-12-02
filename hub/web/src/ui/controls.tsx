import * as stylex from '@stylexjs/stylex';
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/react/collapsible';
import {
  Checkbox,
  CheckboxRow,
  ChipGroup,
  Disclosure as KitDisclosure,
  Popover,
  PopoverContent,
  PopoverTrigger,
  RadioCard,
  RadioGroup,
  SegmentedControl,
  SegmentedControlItem,
  Switch as KitSwitch,
} from 'liquid-glass-ui-sdk';
import { useState, type ReactNode } from 'react';
import { colors, font, media, motion, radius, space, text } from '../theme/tokens.stylex';
import { Hint } from './Button';
import { Icon } from './Icon';

const styles = stylex.create({
  // a row of segments wider than the screen scrolls sideways instead of wrapping into a ragged block
  strip: {
    minWidth: 0,
    maxWidth: '100%',
    // on a phone the row never widens what holds it: it takes the width it is given and scrolls inside it
    contain: { default: null, [media.nav]: 'inline-size' },
    width: { default: null, [media.nav]: '100%' },
    overflowX: 'auto',
    scrollbarWidth: 'none',
    paddingBlock: space.sm,
    marginBlock: `calc(-1 * ${space.sm})`,
  },
  // icon, label and count in one centred row, a little apart
  segment: { display: 'flex', alignItems: 'center', gap: space.xs },
  count: { fontFamily: font.mono, color: colors.muted, fontWeight: 500, fontVariantNumeric: 'tabular-nums' },
  foldTrigger: {
    appearance: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xxs,
    minHeight: { default: 32, [media.coarse]: 44 },
    paddingInline: space.sm,
    borderWidth: 0,
    borderRadius: radius.pill,
    backgroundColor: { default: 'transparent', ':hover': colors.hover },
    color: { default: colors.muted, ':hover': colors.fg },
    fontSize: text.sm,
    fontWeight: 500,
    cursor: 'pointer',
    transitionProperty: 'background-color, color',
    transitionDuration: '120ms',
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.accent}` },
    outlineOffset: 2,
  },
  chevron: {
    display: 'flex',
    transitionProperty: 'transform',
    transitionDuration: '160ms',
    transitionTimingFunction: motion.settle,
  },
  chevronOpen: { transform: 'rotate(180deg)' },
  foldPanel: { borderTopWidth: 1, borderTopStyle: 'solid', borderTopColor: colors.line },
  contents: { display: 'contents' },
  radios: { display: 'grid', gap: space.sm },
  // a thumb's target where a finger is the pointer
  tipTrigger: {
    minWidth: { default: null, [media.coarse]: 44 },
    minHeight: { default: null, [media.coarse]: 44 },
  },
});

// the kit's segmented control is as wide as its segments (else its equal columns shrink and the labels overlap); the strip scrolls
const WHOLE_ROW = { maxWidth: 'none', width: 'max-content' };

/** One of a few views, as the kit's segmented control. An option with an icon shows just the icon, named by a tooltip. */
export function Segments<V extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: V;
  options: { value: V; label: string; count?: number; icon?: string }[];
  onChange: (v: V) => unknown;
  label: string;
}) {
  return (
    <div {...stylex.props(styles.strip)}>
      <SegmentedControl
        aria-label={label}
        value={value}
        onValueChange={(v) => {
          if (typeof v === 'string' && v) void onChange(v as V);
        }}
        style={WHOLE_ROW}
      >
        {options.map((o) => {
          const count = o.count !== undefined && <span {...stylex.props(styles.count)}>{o.count}</span>;
          return o.icon ? (
            <HintedSegment key={o.value} value={o.value} label={o.label}>
              <span {...stylex.props(styles.segment)}>
                <Icon name={o.icon} size={17} />
                {count}
              </span>
            </HintedSegment>
          ) : (
            <SegmentedControlItem key={o.value} value={o.value}>
              <span {...stylex.props(styles.segment)}>
                {o.label}
                {count}
              </span>
            </SegmentedControlItem>
          );
        })}
      </SegmentedControl>
    </div>
  );
}

// the kit copies each segment's face for its lens by the direct child's `value` and children, so they sit here, not on the Hint
function HintedSegment({ value, label, children }: { value: string; label: string; children: ReactNode }) {
  return (
    <Hint tip={label} names render={<SegmentedControlItem value={value} aria-label={label} />}>
      {children}
    </Hint>
  );
}

/** Filter chips with counts; pressing the chosen chip clears it. */
export function ChipFilter({
  value,
  options,
  onChange,
  label,
}: {
  value: string;
  options: { value: string; count: number }[];
  onChange: (v: string) => unknown;
  label: string;
}) {
  return (
    <ChipGroup
      aria-label={label}
      value={value ? [value] : []}
      onValueChange={(v) => void onChange(v[0] ?? '')}
      options={options.map((o) => ({ value: o.value, label: o.value, count: o.count }))}
    />
  );
}

/** The kit's switch; a returned promise keeps it from sending the same change twice while it saves. */
export function Switch({ on, label, onToggle }: { on: boolean; label: string; onToggle: () => unknown }) {
  const [saving, setSaving] = useState(false);
  return (
    <KitSwitch
      checked={on}
      onCheckedChange={(_next, details) => {
        // the owner's value moves once the save lands; a press meanwhile would send the same change twice
        if (saving) {
          details.cancel();
          return;
        }
        const done = onToggle();
        if (done instanceof Promise) {
          setSaving(true);
          void done.finally(() => {
            setSaving(false);
          });
        }
      }}
      aria-label={label}
      aria-busy={saving || undefined}
    />
  );
}

/** The kit's round checkbox. With `children` the whole row (box and text) toggles it; alone, `label` names it.
 * `onToggle` hears whether Shift was held (a range select). */
export function Check({
  on,
  label,
  onToggle,
  children,
}: {
  on: boolean;
  label: string;
  onToggle: (shift: boolean) => unknown;
  children?: ReactNode;
}) {
  const [shift, setShift] = useState(false);
  const props = {
    checked: on,
    onPointerDown: (e: { shiftKey: boolean }) => {
      setShift(e.shiftKey);
    },
    onCheckedChange: () => {
      void onToggle(shift);
      setShift(false);
    },
  };
  return children ? <CheckboxRow {...props}>{children}</CheckboxRow> : <Checkbox {...props} aria-label={label} />;
}

/** An "i" that opens a glass card of explanation. */
export function InfoTip({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Popover>
      <PopoverTrigger variant="plain" size="sm" aria-label={label} {...stylex.props(styles.tipTrigger)}>
        <Icon name="info" size={16} />
      </PopoverTrigger>
      <PopoverContent align="start" aria-label={label}>
        {children}
      </PopoverContent>
    </Popover>
  );
}

/** Folds its content away under a row: `label` (a few words or a whole summary line) is the row, a tap opens it. */
export function Disclosure({ label, defaultOpen, children }: { label: ReactNode; defaultOpen?: boolean; children: ReactNode }) {
  return (
    <KitDisclosure summary={label} defaultOpen={defaultOpen}>
      {children}
    </KitDisclosure>
  );
}

/** Radios as selectable cards; the whole card picks. */
export function RadioCards<V extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: V;
  options: { value: V; title: string; help?: ReactNode }[];
  onChange: (v: V) => unknown;
  label: string;
}) {
  return (
    <RadioGroup
      value={value}
      onValueChange={(v) => {
        if (typeof v === 'string') void onChange(v as V);
      }}
      aria-label={label}
      {...stylex.props(styles.radios)}
    >
      {options.map((o) => (
        <RadioCard key={o.value} value={o.value} title={o.title} help={o.help} />
      ))}
    </RadioGroup>
  );
}

/** A controlled disclosure whose trigger and panel sit apart (FoldTrigger, FoldPanel); it adds no box of its own. */
export function Fold({
  open,
  onOpenChange,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  return (
    <Collapsible
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
      }}
      {...stylex.props(styles.contents)}
    >
      {children}
    </Collapsible>
  );
}

/** A small quiet button with a chevron that turns as its Fold opens. */
export function FoldTrigger({ children }: { children: ReactNode }) {
  return (
    <CollapsibleTrigger {...stylex.props(styles.foldTrigger)}>
      {(s) => (
        <>
          {children}
          <span {...stylex.props(styles.chevron, s.open && styles.chevronOpen)}>
            <Icon name="chevron" size={15} />
          </span>
        </>
      )}
    </CollapsibleTrigger>
  );
}

/** What a Fold opens, under a hairline. */
export const FoldPanel = ({ children }: { children: ReactNode }) => (
  <CollapsiblePanel {...stylex.props(styles.foldPanel)}>{children}</CollapsiblePanel>
);
