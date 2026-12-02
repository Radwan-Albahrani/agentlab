import * as stylex from '@stylexjs/stylex';
import { ScrollArea, ScrollAreaViewport } from '@ui-sdk/react/scroll-area';
import type { ReactNode } from 'react';
import { colors, media, radius, space } from '../theme/tokens.stylex';

type Gap = 'xxs' | 'xs' | 'sm' | 'md' | 'lg' | 'xxl';

const gaps = stylex.create({
  xxs: { gap: space.xxs },
  xs: { gap: space.xs },
  sm: { gap: space.sm },
  md: { gap: space.md },
  lg: { gap: space.lg },
  xxl: { gap: space.xxl },
});

const styles = stylex.create({
  stack: { display: 'grid', minWidth: 0 },
  inline: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', minWidth: 0 },
  nowrap: { flexWrap: 'nowrap' },
  end: { justifyContent: 'flex-end' },
  top: { alignItems: 'flex-start' },
  split: { display: 'flex', justifyContent: 'space-between', gap: space.md, alignItems: 'center', flexWrap: 'wrap' },
  baseline: { alignItems: 'baseline' },
  grid2: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 320px), 1fr))',
    gap: space.xxl,
    alignItems: 'start',
  },
  // cells on hairlines: each cell draws a 1px ring into the 1px gap, so neighbours share a line and a leftover slot
  // stays clear
  tiles: {
    display: 'grid',
    gap: 1,
    padding: 1,
    borderRadius: radius.xl,
    overflow: 'hidden',
  },
  // a strip stretches its cells over the row; a list keeps them one width and leaves the last row's rest empty
  strip: (min: number) => ({ gridTemplateColumns: `repeat(auto-fit, minmax(min(100%, ${min}px), 1fr))` }),
  list: (min: number) => ({ gridTemplateColumns: `repeat(auto-fill, minmax(min(100%, ${min}px), 1fr))` }),
  cols: (n: number, phone: number) => ({
    gridTemplateColumns: { default: `repeat(${n}, minmax(0, 1fr))`, [media.phone]: `repeat(${phone}, minmax(0, 1fr))` },
  }),
  // its one child fills it and may shrink below its content's width, as a grid cell of its own would
  tile: {
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr)',
    minWidth: 0,
    backgroundColor: colors.panel,
    boxShadow: `0 0 0 1px ${colors.line}`,
  },
  tileWarn: { backgroundColor: colors.warnSoft },
  tileBad: { backgroundColor: colors.badSoft },
  span: { gridColumnStart: 1, gridColumnEnd: -1 },
  grow: { flex: '1', minWidth: 0 },
  scroll: { overflowX: 'auto' },
});

export const Stack = ({ gap = 'md', children }: { gap?: Gap; children: ReactNode }) => (
  <div {...stylex.props(styles.stack, gaps[gap])}>{children}</div>
);

export const Inline = ({
  gap = 'sm',
  nowrap,
  end,
  top,
  children,
}: {
  gap?: Gap;
  nowrap?: boolean;
  end?: boolean;
  top?: boolean;
  children: ReactNode;
}) => (
  <div {...stylex.props(styles.inline, gaps[gap], nowrap && styles.nowrap, end && styles.end, top && styles.top)}>{children}</div>
);

export const Split = ({ baseline, children }: { baseline?: boolean; children: ReactNode }) => (
  <div {...stylex.props(styles.split, baseline && styles.baseline)}>{children}</div>
);

export const Grid2 = ({ children }: { children: ReactNode }) => <div {...stylex.props(styles.grid2)}>{children}</div>;
/**
 * A grid of cells on shared hairlines (Stat, Tile). `cols` fixes the column count (`phoneCols` on a phone); otherwise
 * cells are at least `min` wide, stretched over the row, or one width when `list` (a list of like items).
 */
export function Tiles({
  min = 160,
  cols,
  phoneCols = cols,
  list,
  children,
}: {
  min?: number;
  cols?: number;
  phoneCols?: number;
  list?: boolean;
  children: ReactNode;
}) {
  const columns = cols ? styles.cols(cols, phoneCols ?? cols) : list ? styles.list(min) : styles.strip(min);
  return <div {...stylex.props(styles.tiles, columns)}>{children}</div>;
}

/** One cell of Tiles; its child fills it. `span` takes a whole row. */
export const Tile = ({ tone, span, children }: { tone?: 'warn' | 'bad'; span?: boolean; children: ReactNode }) => (
  <div {...stylex.props(styles.tile, tone === 'warn' && styles.tileWarn, tone === 'bad' && styles.tileBad, span && styles.span)}>
    {children}
  </div>
);
export const Grow = ({ children }: { children: ReactNode }) => <div {...stylex.props(styles.grow)}>{children}</div>;
export const HScroll = ({ children }: { children: ReactNode }) => <div {...stylex.props(styles.scroll)}>{children}</div>;

/** A box that scrolls on its own (UI SDK's scroll area): a keyboard can tab to it and scroll it, and it's a named region. */
export const ScrollRegion = ({ label, look, children }: { label: string; look: stylex.StyleXStyles; children: ReactNode }) => (
  <ScrollArea>
    <ScrollAreaViewport {...stylex.props(look)} render={(props) => <section {...props} />} aria-label={label}>
      {children}
    </ScrollAreaViewport>
  </ScrollArea>
);
export const Spacer = () => <span {...stylex.props(styles.grow)} />;
