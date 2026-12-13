import { useSyncExternalStore } from 'react';

/** Whether a media query matches now, following its changes. */
export function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (listener) => {
      const q = matchMedia(query);
      q.addEventListener('change', listener);
      return () => {
        q.removeEventListener('change', listener);
      };
    },
    () => matchMedia(query).matches,
    () => false,
  );
}

/** The sidebar layout (the kit's desktop: 900px and up). */
export const useWide = () => useMedia('(min-width: 900px)');

/** T3's step between a phone and a desktop (Tailwind's `sm`, 640px), which the embedded hub follows. */
export const useT3Wide = () => useMedia('(min-width: 640px)');
