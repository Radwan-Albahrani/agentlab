import * as stylex from '@stylexjs/stylex';
import { useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { colors, text } from '../theme/tokens.stylex';
import { Icon } from './Icon';

const REACH = 88; // px of leftward drag that does it

const styles = stylex.create({
  // the vertical scroll stays the browser's; a sideways drag is ours
  area: { touchAction: 'pan-y' },
  // a row over the action it hides: the row slides, the action stays
  reveal: { position: 'relative', overflow: 'hidden', touchAction: 'pan-y', minWidth: 0 },
  under: {
    position: 'absolute',
    inset: 0,
    display: 'flex',
    alignItems: 'center',
    // iOS's light action on a dark list, dark on a light one
    backgroundColor: colors.fg,
    color: colors.bg,
    pointerEvents: 'none',
  },
  action: {
    display: 'grid',
    justifyItems: 'center',
    alignContent: 'center',
    gap: 2,
    width: 76,
    flexShrink: 0,
    fontSize: text.xs,
    fontWeight: 600,
    willChange: 'transform',
  },
  hidden: { visibility: 'hidden' },
  // opaque, so the action shows only where the row has moved off it
  over: { position: 'relative', minWidth: 0, backgroundColor: colors.panel },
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

/** Past this much of a rightward drag (or this share of the row) a release does the action. */
const ARM = 96;
const ARM_SHARE = 0.42;
// iOS's rubber band: a pull past `limit` gives less and less
const rubber = (over: number, limit: number) => (1 - 1 / ((over * 0.55) / limit + 1)) * limit;
// a spring's settle, and iOS's quick snap when the action arms or lets go
const SPRING = 'cubic-bezier(0.25, 1, 0.5, 1)';
const POP = 'cubic-bezier(0.34, 1.56, 0.64, 1)';

/** Where a row sits for a drag of `dx` px on a row `width` wide: one to one up to most of the row, then a rubber
 * band; a leftward pull barely gives. */
function swipeOffset(dx: number, width: number): number {
  if (dx < 0) return -rubber(-dx, 24);
  const limit = width * 0.7;
  return dx <= limit ? dx : limit + rubber(dx - limit, width * 0.3);
}

/** Whether a release at `offset` on a row `width` wide does the action. */
const swipeArmed = (offset: number, width: number) => offset >= Math.min(ARM, width * ARM_SHARE);

const still = () => 'matchMedia' in window && matchMedia('(prefers-reduced-motion: reduce)').matches;

/** iOS's leading swipe on one row: a finger drags it right to reveal `label` under it, past ARM it arms (the icon
 * pops, a tick of the phone where it can), and a release there does `onAction` while the row springs back. A short
 * drag springs back with nothing done; the row's own tap still works. Touch and pen only, and only a shortcut: the
 * row offers the same action another way. Without `onAction` it is the row alone. */
export function SwipeAction({
  label,
  icon,
  onAction,
  children,
}: {
  label: string;
  icon: string;
  onAction?: () => unknown;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const over = useRef<HTMLDivElement>(null);
  const act = useRef<HTMLSpanElement>(null);
  const drag = useRef<{ x: number; y: number; width: number; moved: boolean; armed: boolean } | null>(null);
  const dragged = useRef(false);
  const [open, setOpen] = useState(false);
  if (!onAction) return <>{children}</>;
  const place = (x: number, ms: number, ease = SPRING) => {
    const row = over.current;
    const icon = act.current;
    if (!row || !icon) return;
    const t = still() ? 0 : ms;
    row.style.transition = t ? `transform ${t}ms ${ease}` : '';
    row.style.transform = x ? `translateX(${x}px)` : '';
    const width = drag.current?.width ?? row.offsetWidth;
    const armed = x > 0 && swipeArmed(x, width);
    // the action rides the row's edge once armed, and grows in as it is revealed
    const grow = Math.min(1, Math.max(0.5, x / ARM));
    icon.style.transition = `transform ${still() ? 0 : 180}ms ${POP}, opacity 120ms`;
    icon.style.transform = `translateX(${armed ? Math.max(0, x - 76) : 0}px) scale(${armed ? 1.12 : grow})`;
    icon.style.opacity = String(Math.min(1, x / 48));
  };
  const down = (e: PointerEvent) => {
    dragged.current = false;
    if (e.pointerType === 'mouse' || !box.current) return;
    drag.current = { x: e.clientX, y: e.clientY, width: box.current.offsetWidth, moved: false, armed: false };
  };
  const move = (e: PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    if (!d.moved) {
      if (Math.abs(e.clientY - d.y) > Math.abs(dx)) {
        drag.current = null; // a scroll, not a swipe
        return;
      }
      if (Math.abs(dx) < 10) return;
      d.moved = dragged.current = true;
      setOpen(true);
    }
    const x = swipeOffset(dx - 10 * Math.sign(dx), d.width);
    const armed = swipeArmed(x, d.width);
    if (armed !== d.armed) {
      d.armed = armed;
      if (armed && 'vibrate' in navigator) navigator.vibrate(8);
    }
    place(x, 0);
  };
  const up = () => {
    const d = drag.current;
    drag.current = null;
    if (!d?.moved) return;
    if (d.armed) {
      // past the edge for a beat, as iOS lets go of a full swipe, then back with the action done
      place(d.width * 0.82, 160, SPRING);
      void onAction();
      setTimeout(() => {
        place(0, 420, POP);
      }, 170);
    } else place(0, 340);
    setTimeout(
      () => {
        setOpen(false);
      },
      d.armed ? 620 : 360,
    );
  };
  return (
    <div
      ref={box}
      {...stylex.props(styles.reveal)}
      data-swiping={open || undefined}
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
      <div {...stylex.props(styles.under, !open && styles.hidden)} aria-hidden>
        <span ref={act} {...stylex.props(styles.action)}>
          <Icon name={icon} size={22} />
          {label}
        </span>
      </div>
      <div ref={over} {...stylex.props(styles.over)}>
        {children}
      </div>
    </div>
  );
}
