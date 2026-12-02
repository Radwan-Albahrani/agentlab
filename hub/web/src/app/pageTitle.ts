import { useEffect, useSyncExternalStore } from 'react';
import type { MenuEntry } from '../ui/Menu';

// The page's title, set by the page (Screen) and shown by the shell's bar once the large title scrolls away; and the
// page's own actions, which the shell's ••• menu holds.
let title = '';
let actions: MenuEntry[] = [];
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const changed = () => {
  listeners.forEach((l) => {
    l();
  });
};

export const usePageTitle = () => useSyncExternalStore(subscribe, () => title);
export const usePageActions = () => useSyncExternalStore(subscribe, () => actions);

/** Names the page: the browser tab and the shell's bar. */
export function useTitle(name: string) {
  useEffect(() => {
    document.title = `${name} · Agents`;
    title = name;
    changed();
  }, [name]);
}

/** Puts the page's actions in the shell's ••• menu while the page is shown (pass a stable list: useMemo). */
export function useActions(entries: MenuEntry[]) {
  useEffect(() => {
    actions = entries;
    changed();
    return () => {
      actions = [];
      changed();
    };
  }, [entries]);
}
