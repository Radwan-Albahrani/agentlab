import * as stylex from '@stylexjs/stylex';
import { springEasing, springs } from 'liquid-glass-ui-sdk';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { Tone } from '../api/types';
import { colors, motion, space } from '../theme/tokens.stylex';

const rise = stylex.keyframes({ from: { opacity: 0, transform: 'translateY(4px)' } });
// moved, not repainted: a transform runs on the compositor, a background position repaints every frame
const run = stylex.keyframes({ to: { transform: 'translateX(20px)' } });
const blink = stylex.keyframes({ '50%': { opacity: 0 } });
const pulse = stylex.keyframes({ '50%': { opacity: 0.25 } });

const styles = stylex.create({
  // the console's "work in progress": a dashed line running along an edge of its (relatively positioned) parent
  liveLine: {
    position: 'absolute',
    insetInline: 0,
    bottom: 0,
    height: 1,
    pointerEvents: 'none',
    overflow: 'hidden',
    '::before': {
      content: '""',
      position: 'absolute',
      insetBlock: 0,
      left: -20,
      right: 0,
      backgroundImage: `repeating-linear-gradient(90deg, ${colors.info} 0 6px, transparent 6px 10px)`,
      backgroundSize: '20px 1px',
      animationName: run,
      animationDuration: '1s',
      animationTimingFunction: 'linear',
      animationIterationCount: 'infinite',
    },
  },
  liveTop: { top: 0, bottom: 'auto' },
  liveInline: { position: 'relative', display: 'block', marginBlockStart: space.xs },
  // a block cursor: working right now
  blink: {
    display: 'inline-block',
    width: 6,
    height: 11,
    flexShrink: 0,
    verticalAlign: -1,
    backgroundColor: colors.info,
    animationName: blink,
    animationDuration: '1s',
    animationTimingFunction: 'steps(1)',
    animationIterationCount: 'infinite',
  },
  dot: {
    display: 'inline-block',
    width: 7,
    height: 7,
    flexShrink: 0,
    backgroundColor: 'currentColor',
    animationName: pulse,
    animationDuration: '1.6s',
    animationIterationCount: 'infinite',
  },
  steady: { animationName: 'none' },
  ok: { backgroundColor: colors.ok },
  warn: { backgroundColor: colors.warn },
  bad: { backgroundColor: colors.bad },
  info: { backgroundColor: colors.info },
  idle: { backgroundColor: colors.faint },
  appear: (delay: string) => ({
    animationName: rise,
    animationDuration: '220ms',
    animationTimingFunction: motion.settle,
    // backwards, not both: a held last frame would override the element's own hover styles
    animationFillMode: 'backwards',
    animationDelay: delay,
  }),
  contents: { minWidth: 0 },
});

/** Fades and lifts its children in on first render; `i` staggers siblings. */
export const Appear = ({ i = 0, children }: { i?: number; children: ReactNode }) => (
  <div {...stylex.props(styles.contents, styles.appear(`${Math.min(i, 12) * 30}ms`))}>{children}</div>
);

/** Running dashed line along the parent's bottom (or `top`) edge, or `inline` as its own line under the content. */
export const LiveLine = ({ top, inline }: { top?: boolean; inline?: boolean }) => (
  <span {...stylex.props(styles.liveLine, top && styles.liveTop, inline && styles.liveInline)} aria-hidden="true" />
);

/** A blinking block cursor: working right now. */
export const Blink = () => <i {...stylex.props(styles.blink)} aria-hidden="true" />;

/** A small square light that breathes while something is live; `steady` holds it (e.g. a lost connection). Without a
 * tone it takes the text colour around it. */
export const PulseDot = ({ tone, steady }: { tone?: Exclude<Tone, ''>; steady?: boolean }) => (
  <i {...stylex.props(styles.dot, tone && styles[tone], steady && styles.steady)} aria-hidden="true" />
);

const still = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// the kit's springs as easings: a moved item glides, a new one pops in as a popup does
let eased: { glide: { easing: string; duration: number }; enter: { easing: string; duration: number } } | null = null;
const easings = () => (eased ??= { glide: springEasing(springs.pop), enter: springEasing(springs.popup) });

// where each item stood before a change, per root, until the change renders
const before = new WeakMap<Element, { at: number; rects: Map<string, DOMRect> }>();
// only what is in sight moves, and never more than this many
const FLIP_MAX = 80;

const inSight = (r: DOMRect) => r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth;

/** Notes where each `data-flip` item of every `data-flip-root` stands, so the next change useFlip sees slides the moved
 * ones from there and pops the new ones in. Call it just before a change that moves things (a status, a column shown). */
export function captureFlip() {
  if (still()) return;
  for (const root of document.querySelectorAll('[data-flip-root]')) {
    const rects = new Map<string, DOMRect>();
    for (const el of root.querySelectorAll<HTMLElement>('[data-flip]')) {
      if (rects.size >= FLIP_MAX) break;
      const r = el.getBoundingClientRect();
      if (inSight(r)) rects.set(el.dataset.flip ?? '', r);
    }
    before.set(root, { at: performance.now(), rects });
  }
}

/** FLIP for the `data-flip` items under `ref` (marked `data-flip-root`): once `a` or `b` changes after a captureFlip,
 * each moved item slides from where it was and each new one pops in. Transform and opacity only, on the compositor. */
export function useFlip(ref: RefObject<HTMLElement | null>, a: unknown, b?: unknown) {
  useLayoutEffect(() => {
    const root = ref.current;
    const was = root && before.get(root);
    if (!root || !was) return;
    before.delete(root);
    // a capture whose change never came is stale
    if (performance.now() - was.at > 1500 || still()) return;
    const { glide, enter } = easings();
    // an item inside a moved one (a card in a column) only moves by its own part; inside a new one it comes with it
    const moved = new Map<Element, { dx: number; dy: number } | 'new'>();
    let n = 0;
    for (const el of root.querySelectorAll<HTMLElement>('[data-flip]')) {
      if (n >= FLIP_MAX) break;
      const now = el.getBoundingClientRect();
      if (!inSight(now)) continue;
      const outer = el.parentElement?.closest('[data-flip]');
      const carried = outer ? moved.get(outer) : undefined;
      if (carried === 'new') continue;
      const old = was.rects.get(el.dataset.flip ?? '');
      if (!old) {
        n++;
        moved.set(el, 'new');
        el.animate(
          [
            { opacity: 0, transform: 'scale(0.96)' },
            { opacity: 1, transform: 'none' },
          ],
          enter,
        );
        continue;
      }
      const dx = old.left - now.left;
      const dy = old.top - now.top;
      moved.set(el, { dx, dy });
      const ownX = dx - (carried?.dx ?? 0);
      const ownY = dy - (carried?.dy ?? 0);
      if (Math.abs(ownX) < 1 && Math.abs(ownY) < 1) continue;
      n++;
      el.animate([{ transform: `translate(${ownX}px, ${ownY}px)` }, { transform: 'none' }], glide);
    }
  }, [ref, a, b]);
}

/** `value`, eased towards each new value over `ms`; counts up on first show from 10 on (a 0 → 1 reads as a glitch). Given
 * `round` (what is shown is rounded to it), it renders only when the shown value changes, not every frame. */
export function useTween(value: number, ms = 700, round = 0): number {
  const [shown, setShown] = useState(still() || Math.abs(value) < 10 ? value : 0);
  const from = useRef(shown);
  useEffect(() => {
    if (still()) return;
    const start = performance.now();
    const a = from.current;
    let frame = 0;
    const step = (t: number) => {
      const k = Math.min(1, (t - start) / ms);
      const v = a + (value - a) * (1 - (1 - k) ** 3);
      from.current = v;
      setShown(round && k < 1 ? Math.round(v / round) * round : v);
      if (k < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [value, ms, round]);
  return still() ? value : shown;
}

/** A number that counts to its value and glides between updates. */
export function Num({ value, digits = 0 }: { value: number; digits?: number }) {
  const v = useTween(value, 700, 10 ** -digits);
  return <>{v.toFixed(digits)}</>;
}
