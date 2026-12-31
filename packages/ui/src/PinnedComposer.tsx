import * as stylex from '@stylexjs/stylex';
import { Button, Icon } from 'liquid-glass-ui-sdk';
import { colors, font, layer, media, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useKeyboardUp } from './hooks/useKeyboardUp';

// A phone's composer pinned to the foot of the screen, as Linear's and Messages' are: in the tab bar's place while
// reading, riding on the keyboard while typing, its formatting keys under it then. Focusing it never scrolls the page,
// and the page keeps room under itself for it.

const ROOM = '--composer-room'; // read by the Page's padding
const SWIPE = 40; // px a finger goes down the page to close the keyboard
const MENU_GONE = 350; // ms until a menu that started the answer has closed
const KEYBOARD_WAIT = 700; // ms before answering is shown without a keyboard
const TEXT = 'textarea, input';

const styles = stylex.create({
  dock: {
    position: 'fixed',
    zIndex: layer.bar,
    left: 0,
    right: 0,
    bottom: 0,
    display: { default: 'grid', [media.desktop]: 'none' },
    gap: space.xs,
    paddingTop: space.md,
    paddingBottom: `max(${space.md}, env(safe-area-inset-bottom))`,
    paddingInline: space.lg,
    backgroundColor: colors.bg,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.line,
  },
  // on the keyboard: no room kept for the home indicator, which it covers
  up: { paddingBottom: space.xs },
  note: { display: 'flex', alignItems: 'center', gap: space.md, minWidth: 0 },
  noteText: {
    flexGrow: 1,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontFamily: font.sans,
    fontSize: type.footnote,
    fontWeight: 600,
    color: colors.muted,
  },
  line: { display: 'flex', alignItems: 'flex-end', gap: space.md, minWidth: 0 },
  field: { flexGrow: 1, minWidth: 0 },
  trailing: { display: 'flex', alignItems: 'center', flexShrink: 0, minHeight: 44 },
});

/** Moves it onto the keyboard (by transform, in step with the visible viewport) and keeps the page's room for it. */
function usePlace(dock: RefObject<HTMLElement | null>, lifted: boolean) {
  useLayoutEffect(() => {
    const el = dock.current;
    if (!el) return;
    const v = typeof visualViewport === 'object' ? visualViewport : null;
    const place = () => {
      const below = lifted && v ? Math.max(0, document.documentElement.clientHeight - (v.offsetTop + v.height)) : 0;
      el.style.setProperty('transform', below ? `translate3d(0, ${-below}px, 0)` : '');
      document.documentElement.style.setProperty(ROOM, `${el.offsetHeight + below}px`);
    };
    place();
    const sized = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : null;
    sized?.observe(el);
    v?.addEventListener('resize', place);
    v?.addEventListener('scroll', place);
    addEventListener('resize', place);
    return () => {
      sized?.disconnect();
      v?.removeEventListener('resize', place);
      v?.removeEventListener('scroll', place);
      removeEventListener('resize', place);
    };
  }, [dock, lifted]);
  useLayoutEffect(
    () => () => {
      document.documentElement.style.removeProperty(ROOM);
    },
    [],
  );
}

function useFocusInside(dock: RefObject<HTMLElement | null>) {
  const [inside, setInside] = useState(false);
  // before the first paint, so a field focused as it mounts is seen
  useLayoutEffect(() => {
    const el = dock.current;
    if (!el) return;
    const into = () => {
      setInside(true);
    };
    const out = (e: FocusEvent) => {
      if (!(e.relatedTarget instanceof Node && el.contains(e.relatedTarget))) setInside(false);
    };
    el.addEventListener('focusin', into);
    el.addEventListener('focusout', out);
    return () => {
      el.removeEventListener('focusin', into);
      el.removeEventListener('focusout', out);
    };
  }, [dock]);
  return inside;
}

// iOS scrolls the page to show a field a tap focuses: the tap focuses it itself instead, inside its own event, as iOS
// shows a keyboard only then
function useQuietFocus(dock: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const el = dock.current;
    if (!el) return;
    let from: { x: number; y: number } | null = null;
    const start = (e: TouchEvent) => {
      const t = e.touches[0];
      from = t ? { x: t.clientX, y: t.clientY } : null;
    };
    const end = (e: TouchEvent) => {
      const field = e.target instanceof Element ? e.target.closest<HTMLElement>(TEXT) : null;
      const t = e.changedTouches[0];
      if (!field || field === document.activeElement || !from || !t) return;
      if (Math.hypot(t.clientX - from.x, t.clientY - from.y) > 10) return;
      e.preventDefault();
      field.focus({ preventScroll: true });
    };
    // a press beside the field keeps its focus, and so the keyboard
    const hold = (e: MouseEvent) => {
      if (e.target instanceof Element && !e.target.closest(TEXT)) e.preventDefault();
    };
    el.addEventListener('touchstart', start, { passive: true });
    el.addEventListener('touchend', end);
    el.addEventListener('mousedown', hold);
    return () => {
      el.removeEventListener('touchstart', start);
      el.removeEventListener('touchend', end);
      el.removeEventListener('mousedown', hold);
    };
  }, [dock]);
}

// a swipe down on the page puts the keyboard away
function useSwipeToClose(dock: RefObject<HTMLElement | null>, up: boolean) {
  useEffect(() => {
    const el = dock.current;
    if (!el || !up) return;
    let from: { x: number; y: number } | null = null;
    const start = (e: TouchEvent) => {
      const t = e.touches[0];
      from = t && !el.contains(e.target as Node) ? { x: t.clientX, y: t.clientY } : null;
    };
    const move = (e: TouchEvent) => {
      const t = e.touches[0];
      if (!from || !t) return;
      const down = t.clientY - from.y;
      if (down > SWIPE && down > Math.abs(t.clientX - from.x)) {
        from = null;
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      }
    };
    document.addEventListener('touchstart', start, { passive: true });
    document.addEventListener('touchmove', move, { passive: true });
    return () => {
      document.removeEventListener('touchstart', start);
      document.removeEventListener('touchmove', move);
    };
  }, [dock, up]);
}

// scrolls the thing being answered to just above it, once, when the keyboard is up (or shortly, with none)
function useReveal(dock: RefObject<HTMLElement | null>, id: string | undefined, up: boolean) {
  // what was scrolled to; again once if the keyboard only rose after that
  const shown = useRef({ id: '', up: false });
  useEffect(() => {
    if (!id) {
      shown.current = { id: '', up: false };
      return;
    }
    if (shown.current.id === id && (shown.current.up || !up)) return;
    const go = () => {
      const target = document.querySelector(`[id="${id}"]`);
      const el = dock.current;
      if (!target || !el) return;
      shown.current = { id, up };
      const by = target.getBoundingClientRect().bottom - el.getBoundingClientRect().top + 8;
      window.scrollBy({
        top: by,
        behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
      });
    };
    // after a menu it was picked from has closed, which puts the page's scroll back
    const later = setTimeout(go, up ? MENU_GONE : KEYBOARD_WAIT);
    return () => {
      clearTimeout(later);
    };
  }, [dock, id, up]);
}

/** The phone's pinned composer: `children` (an Editor) with `trailing` (the send circle) beside it, and `tools` (its
 * formatting keys) under them while the keyboard is up for it. `note` is a slim line over it with a cross ("Replying
 * to Sam"); `reveal` the id of what it answers, scrolled to just above it. On a desktop it is not shown: the screen
 * keeps its editor where it stands. Name it with `label`. */
export function PinnedComposer({
  label,
  children,
  trailing,
  tools,
  note,
  reveal,
}: {
  label: string;
  children: ReactNode;
  trailing?: ReactNode;
  tools?: ReactNode;
  note?: { text: string; onClose: () => void } | undefined;
  reveal?: string | undefined;
}) {
  const dock = useRef<HTMLElement>(null);
  const inside = useFocusInside(dock);
  const up = useKeyboardUp() && inside;
  usePlace(dock, up);
  useQuietFocus(dock);
  useSwipeToClose(dock, up);
  useReveal(dock, reveal, up);
  // on the body: a transformed page would move a fixed box with it
  return createPortal(
    <section ref={dock} aria-label={label} data-pinned-composer {...stylex.props(styles.dock, up && styles.up)}>
      {note && (
        <div {...stylex.props(styles.note)}>
          <span aria-live="polite" {...stylex.props(styles.noteText)}>
            {note.text}
          </span>
          <Button variant="plain" size="sm" aria-label="Cancel" onClick={note.onClose}>
            <Icon name="close" />
          </Button>
        </div>
      )}
      <div {...stylex.props(styles.line)}>
        <div {...stylex.props(styles.field)}>{children}</div>
        {trailing && <div {...stylex.props(styles.trailing)}>{trailing}</div>}
      </div>
      {up && tools}
    </section>,
    document.body,
  );
}
