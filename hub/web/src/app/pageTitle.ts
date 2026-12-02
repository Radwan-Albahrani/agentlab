import { useEffect, useSyncExternalStore } from 'react';

// The page's title, set by the page (Screen) and shown by the shell's bar once the large title scrolls away.
let title = '';
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const usePageTitle = () => useSyncExternalStore(subscribe, () => title);

/** Names the page: the browser tab and the shell's bar. */
export function useTitle(name: string) {
  useEffect(() => {
    document.title = `${name} · Agents`;
    title = name;
    listeners.forEach((l) => {
      l();
    });
  }, [name]);
}
