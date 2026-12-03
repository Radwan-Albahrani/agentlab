import { useEffect, useState, type RefObject } from 'react';

/** The part of the page in sight (the visual viewport) and how much of the screen's foot the keyboard covers. */
interface Visible {
  top: number;
  height: number;
  keyboard: number;
}

const read = (): Visible => {
  const v = window.visualViewport;
  const full = document.documentElement.clientHeight;
  if (!v) return { top: 0, height: full, keyboard: 0 };
  return { top: v.offsetTop, height: v.height, keyboard: Math.max(0, Math.round(full - v.offsetTop - v.height)) };
};

export function useVisible(on = true): Visible {
  const [seen, setSeen] = useState(read);
  useEffect(() => {
    const v = window.visualViewport;
    if (!on || !v) return;
    const update = () => {
      setSeen(read());
    };
    update();
    v.addEventListener('resize', update);
    v.addEventListener('scroll', update);
    return () => {
      v.removeEventListener('resize', update);
      v.removeEventListener('scroll', update);
    };
  }, [on]);
  return seen;
}

const TEXT = 'textarea, select, [contenteditable=""], [contenteditable="true"], input';
const NOT_TEXT = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file', 'image', 'hidden']);

const typingIn = (el: Element | null) =>
  !!el?.matches(TEXT) && !(el instanceof HTMLInputElement && NOT_TEXT.has(el.type)) && !(el as HTMLElement).inert;

/** Floating chrome steps aside while a text field outside `own` is focused or a dialog or sheet is open. */
export function useChromeAway(own: RefObject<HTMLElement | null>, on = true): boolean {
  const [away, setAway] = useState(false);
  useEffect(() => {
    if (!on) return;
    let frame = 0;
    const check = () => {
      cancelAnimationFrame(frame);
      const mine = (el: Element) => !!own.current?.contains(el);
      const active = document.activeElement;
      const typing = typingIn(active) && !!active && !mine(active);
      const dialog = [...document.querySelectorAll('[role="dialog"][data-open], [role="alertdialog"][data-open]')].some(
        (el) => !mine(el),
      );
      setAway(typing || dialog);
    };
    // focus moving between two fields passes through the page: wait a frame before showing the chrome again
    const later = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(check);
    };
    check();
    document.addEventListener('focusin', check);
    document.addEventListener('focusout', later);
    const seen = new MutationObserver(later);
    seen.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-open'] });
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('focusin', check);
      document.removeEventListener('focusout', later);
      seen.disconnect();
    };
  }, [own, on]);
  return on && away;
}
