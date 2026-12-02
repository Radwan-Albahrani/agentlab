import * as stylex from '@stylexjs/stylex';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useLayoutEffect, useState, type ReactNode, type RefObject } from 'react';

const styles = stylex.create({
  // the whole list's height, so the scroller's bar is right; only the rows near view are in it
  room: (height: number) => ({ position: 'relative', height }),
  shown: (top: number) => ({ position: 'absolute', insetInline: 0, top: 0, transform: `translateY(${top}px)` }),
});

/**
 * A long list in its own scroller drawn only where it is scrolled to: the rows in view and a few either side, each
 * measured as it is drawn (rows may wrap).
 */
export function VirtualRows({
  count,
  scroller,
  estimate,
  row,
}: {
  count: number;
  scroller: RefObject<HTMLElement | null>;
  estimate: number;
  row: (index: number) => ReactNode;
}) {
  // its functions can't be memoized, and nothing here is
  // oxlint-disable-next-line react/incompatible-library
  const v = useVirtualizer({ count, getScrollElement: () => scroller.current, estimateSize: () => estimate, overscan: 12 });
  // a scroller mounted with the list is not there on the first render: draw again once it is, or no row ever shows
  const [, mounted] = useState(false);
  useLayoutEffect(() => {
    mounted(true);
  }, []);
  const items = v.getVirtualItems();
  return (
    <div {...stylex.props(styles.room(v.getTotalSize()))}>
      <div {...stylex.props(styles.shown(items[0]?.start ?? 0))}>
        {items.map((it) => (
          <div key={it.key} data-index={it.index} ref={v.measureElement}>
            {row(it.index)}
          </div>
        ))}
      </div>
    </div>
  );
}
