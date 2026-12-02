import * as stylex from '@stylexjs/stylex';
import { useRef, type PointerEvent, type ReactNode } from 'react';

const REACH = 88; // px of leftward drag that does it

const styles = stylex.create({
  // the vertical scroll stays the browser's; a sideways drag is ours
  area: { touchAction: 'pan-y' },
});

/** A touch shortcut on a list's rows: drag a row (its `li`) left past REACH to `onSwipe(row index)`; the row's own tap
 * still works, and the list stays a list. Touch only, and only a shortcut: what it does is offered elsewhere too. */
export function SwipeRows({ onSwipe, children }: { onSwipe: (index: number) => void; children: ReactNode }) {
  const drag = useRef<{ x: number; y: number; row: HTMLElement; moved: boolean } | null>(null);
  const dragged = useRef(false);
  const slide = (row: HTMLElement, x: number) => {
    row.style.transform = x ? `translateX(${x}px)` : '';
    row.style.opacity = x ? String(Math.max(0.4, 1 + x / (REACH * 3))) : '';
    row.style.transition = x ? '' : 'transform 220ms, opacity 220ms';
  };
  const down = (e: PointerEvent) => {
    dragged.current = false;
    const row = (e.target as HTMLElement).closest('li');
    if (e.pointerType === 'mouse' || !row) return;
    drag.current = { x: e.clientX, y: e.clientY, row, moved: false };
  };
  const move = (e: PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    if (!d.moved) {
      if (Math.abs(e.clientY - d.y) > Math.abs(dx)) drag.current = null; // a scroll, not a swipe
      if (Math.abs(dx) < 10) return;
      d.moved = dragged.current = true;
    }
    slide(d.row, Math.min(0, dx));
  };
  const up = (e: PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    if (!d?.moved) return;
    slide(d.row, 0);
    if (e.clientX - d.x <= -REACH && d.row.parentElement) onSwipe([...d.row.parentElement.children].indexOf(d.row));
  };
  return (
    <div
      {...stylex.props(styles.area)}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onClickCapture={(e) => {
        // the drag's release is no tap on the row
        if (dragged.current) {
          e.preventDefault();
          e.stopPropagation();
        }
        dragged.current = false;
      }}
    >
      {children}
    </div>
  );
}
