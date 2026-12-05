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
import { springEasing, springs } from 'liquid-glass-ui-sdk/motion';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { colors, font, media, motion, radius, space, text } from '../theme/tokens.stylex';
import { Hint } from './Button';
import { Icon } from './Icon';

const styles = stylex.create({
  // a row of segments wider than the screen scrolls sideways instead of wrapping into a ragged block
  strip: {
    minWidth: 0,
    maxWidth: '100%',
    // on a phone the row never widens what holds it: it takes the width it is given and scrolls inside it
    containerType: { default: null, [media.nav]: 'inline-size' },
    width: { default: null, [media.nav]: '100%' },
    overflowX: 'auto',
    scrollbarWidth: 'none',
    paddingBlock: space.sm,
    marginBlock: `calc(-1 * ${space.sm})`,
  },
  // icon, label and count in one centred row, a little apart
  segment: { display: 'flex', alignItems: 'center', gap: space.xs },
  // in a strip as narrow as a 320 px phone's sheet, three labels like Hands-off fit with tighter sides
  tight: {
    minWidth: { default: null, '@container (max-width: 279.98px)': 0 },
    paddingInline: { default: null, '@container (max-width: 279.98px)': 6 },
  },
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
            <SegmentedControlItem key={o.value} value={o.value} {...stylex.props(styles.tight)}>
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

// the kit's springs for a fold: what slides settles without overshoot, what goes leaves quickly
const SLIDE = springEasing(springs.cross);
const FADE_OUT = springEasing(springs.popupOut);
const stillMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

// a folded body keeps what the browser worked out for it (content-visibility: hidden, which also takes it out of the
// tab order and hit testing; not inert, which would restyle every row), so opening it again is quick
function shut(el: HTMLElement, on: boolean) {
  el.hidden = false;
  el.style.contentVisibility = on ? 'hidden' : '';
  if (on) el.setAttribute('aria-hidden', 'true');
  else el.removeAttribute('aria-hidden');
}

/**
 * A long section's body that folds away under its head (the head is the caller's, with `aria-controls={id}`). It is
 * drawn the first time it opens and kept after, so folding again only hides it. Nothing animates its height: the body
 * fades and what follows the section slides by its height on the compositor, and the page's layout changes once.
 */
export function FoldBody({ id, open, children }: { id: string; open: boolean; children: ReactNode }) {
  const body = useRef<HTMLDivElement>(null);
  const [drawn, setDrawn] = useState(open);
  if (open && !drawn) setDrawn(true);
  // folded at first it has nothing drawn yet and is simply hidden; after that the effect below owns how it hides, so a
  // fold's end decides when
  const [hiddenAtFirst] = useState(!open);
  const running = useRef<Animation[]>([]);
  const was = useRef(open);
  useLayoutEffect(() => {
    const el = body.current;
    if (!el || was.current === open) return;
    was.current = open;
    // a tap mid-fold turns it around from where the page is laid out now
    for (const a of running.current) a.cancel();
    running.current = [];
    if (stillMotion() || typeof el.animate !== 'function') {
      shut(el, !open);
      return;
    }
    // what follows the section (the next sections, and what follows their list) moves by the body's height
    const after: Element[] = [];
    for (let at = el.parentElement, up = 0; at && up < 2; at = at.parentElement, up++)
      for (let next = at.nextElementSibling; next; next = next.nextElementSibling) after.push(next);
    shut(el, false);
    const height = el.offsetHeight;
    const slide = (from: number, to: number) =>
      after.map((n) =>
        n.animate([{ transform: `translateY(${from}px)` }, { transform: `translateY(${to}px)` }], {
          duration: SLIDE.duration,
          easing: SLIDE.easing,
          fill: 'forwards',
        }),
      );
    if (open) {
      running.current = [
        el.animate(
          [
            { opacity: 0, transform: 'translateY(-8px)' },
            { opacity: 1, transform: 'none' },
          ],
          {
            duration: SLIDE.duration,
            easing: SLIDE.easing,
          },
        ),
        ...slide(-height, 0),
      ];
      for (const a of running.current)
        a.onfinish = () => {
          a.cancel();
        };
      return;
    }
    const fade = el.animate([{ opacity: 1 }, { opacity: 0, transform: 'translateY(-8px)' }], {
      duration: FADE_OUT.duration,
      easing: FADE_OUT.easing,
      fill: 'forwards',
    });
    const going = [fade, ...slide(0, -height)];
    running.current = going;
    // the layout changes once, when it has gone: hidden, and the slid sections back in their own places (a canceled
    // fold rejects, and leaves the page to the one that turned it around)
    void Promise.all(going.map((a) => a.finished)).then(
      () => {
        shut(el, true);
        for (const a of going) a.cancel();
        running.current = [];
      },
      () => undefined,
    );
  }, [open]);
  return (
    <div ref={body} id={id} hidden={hiddenAtFirst}>
      {drawn && children}
    </div>
  );
}
