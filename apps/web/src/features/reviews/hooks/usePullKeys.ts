import { useEffect } from 'react';

const typing = (el: EventTarget | null) =>
  el instanceof HTMLElement && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));
const dialogOpen = () => !!document.querySelector('[role="dialog"][data-open]:not([data-ending-style])');

/** The list's keys on a desktop: J and K move between the rows' titles, R and W press the focused row's Review and
 * Watch, / goes to the search (Enter is the focused title's own). */
export function usePullKeys() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || typing(e.target) || dialogOpen()) return;
      if (e.key === '/') {
        const field = document.querySelector<HTMLInputElement>('input[data-pull-search]');
        if (!field) return;
        e.preventDefault();
        field.focus();
        return;
      }
      const row = document.activeElement?.closest('[data-pull]');
      if (e.key === 'r' || e.key === 'w') {
        const press = row?.querySelector<HTMLElement>(e.key === 'r' ? '[data-pull-review]' : '[data-pull-watch]');
        if (!press) return;
        e.preventDefault();
        press.click();
        return;
      }
      const step = e.key === 'j' ? 1 : e.key === 'k' ? -1 : 0;
      if (!step) return;
      const titles = [...document.querySelectorAll<HTMLElement>('[data-pull-open]')];
      const at = titles.findIndex((t) => t.closest('[data-pull]') === row);
      const to = at === -1 ? (step > 0 ? 0 : titles.length - 1) : Math.min(titles.length - 1, Math.max(0, at + step));
      if (!titles[to]) return;
      e.preventDefault();
      titles[to].focus();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, []);
}
