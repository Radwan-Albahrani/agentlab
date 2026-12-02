import * as stylex from '@stylexjs/stylex';
import { Tabs as Root, TabsList, TabsPanel, TabsTab } from 'liquid-glass-ui-sdk';
import { type ReactNode, useEffect, useRef } from 'react';
import { colors, font, media, space, text } from '../theme/tokens.stylex';
import { Icon } from './Icon';

const styles = stylex.create({
  // more tabs than the width: the row scrolls sideways (it never sticks: one bar at the top is the shell's)
  strip: {
    minWidth: 0,
    // the row never widens what holds it: it takes the width it is given and scrolls inside it
    contain: 'inline-size',
    overflowX: 'auto',
    scrollbarWidth: 'none',
    // room for the held tab's lens, which grows past the row
    paddingBlock: space.sm,
    marginBlock: `calc(-1 * ${space.sm})`,
  },
  // a block, or kit 0.2.0 trims the face to the icon's foot and the label rides high
  label: { display: 'flex', alignItems: 'center', gap: space.xs },
  // phones: text only, so more tabs fit the width
  icon: { display: { default: 'inline-flex', [media.nav]: 'none' } },
  count: { fontFamily: font.mono, fontSize: text.xs, color: colors.muted, fontVariantNumeric: 'tabular-nums' },
  alert: {
    minWidth: 18,
    height: 18,
    paddingInline: space.xxs,
    borderRadius: 999,
    display: 'inline-grid',
    placeItems: 'center',
    fontSize: text.xxs,
    fontWeight: 600,
    color: colors.accentFg,
    backgroundColor: colors.accent,
  },
  panel: { display: 'grid', gap: space.huge, minWidth: 0 },
});

// the kit's row of tabs keeps the width its tabs need, so a long row scrolls in the strip instead
const WHOLE_ROW = { maxWidth: 'none' };

export interface TabItem {
  value: string;
  label: string;
  icon?: string;
  count?: number;
  alert?: boolean; // the count waits on you
  content: ReactNode;
}

/** The kit's tabs: a segmented row whose selection springs between tabs and lifts into a lens while held. */
export function Tabs({
  items,
  value,
  onChange,
  label,
}: {
  items: TabItem[];
  value: string;
  onChange: (value: string) => void;
  label: string;
}) {
  const strip = useRef<HTMLDivElement>(null);
  // bring the chosen tab into the strip (sideways only, so the page never moves)
  useEffect(() => {
    const row = strip.current;
    const on = row?.querySelector<HTMLElement>('[role="tab"][data-selected]');
    if (!row || !on) return;
    const left = on.offsetLeft - 32;
    const right = on.offsetLeft + on.offsetWidth + 32 - row.clientWidth;
    if (left < row.scrollLeft) row.scrollLeft = left;
    else if (right > row.scrollLeft) row.scrollLeft = right;
  }, [value]);
  return (
    <Root
      value={value}
      onValueChange={(v) => {
        if (typeof v === 'string') onChange(v);
      }}
    >
      <div ref={strip} {...stylex.props(styles.strip)}>
        <TabsList aria-label={label} style={WHOLE_ROW}>
          {items.map((t) => (
            <TabsTab key={t.value} value={t.value}>
              <span {...stylex.props(styles.label)}>
                {t.icon && (
                  <span {...stylex.props(styles.icon)}>
                    <Icon name={t.icon} size={16} />
                  </span>
                )}
                {t.label}
                {!!t.count && <span {...stylex.props(t.alert ? styles.alert : styles.count)}>{t.count}</span>}
              </span>
            </TabsTab>
          ))}
        </TabsList>
      </div>
      {items.map((t) => (
        <TabsPanel key={t.value} value={t.value}>
          <div {...stylex.props(styles.panel)}>{t.content}</div>
        </TabsPanel>
      ))}
    </Root>
  );
}
