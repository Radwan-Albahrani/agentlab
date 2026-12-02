import * as stylex from '@stylexjs/stylex';
import { Tabs as Root, TabsList, TabsPanel, TabsTab } from 'liquid-glass-ui-sdk';
import type { CSSProperties, ReactNode } from 'react';
import { colors, font, media, space, text } from '../theme/tokens.stylex';
import { Icon } from './Icon';

const styles = stylex.create({
  // the width the tabs share on a phone (it never sticks: one bar at the top is the shell's)
  row: { containerType: 'inline-size', minWidth: 0 },
  // phones: the tabs share the whole width and never scroll sideways (the kit's hold lens owns a sideways drag)
  tab: { '--lg-tab-width': { default: null, [media.nav]: 'calc(100cqi / var(--tabs))' } },
  // icon, label and count in one centred row, a little apart
  label: { display: 'flex', alignItems: 'center', gap: space.xs },
  // phones: text only, so the tabs fit the width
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

export interface TabItem {
  value: string;
  label: string;
  icon?: string;
  count?: number;
  alert?: boolean; // the count waits on you
  content: ReactNode;
}

/** A page's few views (four at most, with short names, so a phone fits them): the kit's segmented row of tabs, whose
 * selection springs between tabs and lifts into a lens while held. */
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
  return (
    <Root
      value={value}
      onValueChange={(v) => {
        if (typeof v === 'string') onChange(v);
      }}
    >
      <div {...stylex.props(styles.row)} style={{ '--tabs': items.length } as CSSProperties}>
        <TabsList aria-label={label}>
          {items.map((t) => (
            <TabsTab key={t.value} value={t.value} {...stylex.props(styles.tab)}>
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
