import { useKeyboardUp as useViewportShrunk } from 'liquid-glass-ui-sdk';
import { useSyncExternalStore } from 'react';

const FIELD = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

const watchFocus = (changed: () => void) => {
  document.addEventListener('focusin', changed);
  document.addEventListener('focusout', changed);
  return () => {
    document.removeEventListener('focusin', changed);
    document.removeEventListener('focusout', changed);
  };
};

const typing = () => document.activeElement?.matches(FIELD) ?? false;

/** Whether a field has the focus: without one there is no on-screen keyboard. */
export const useTyping = () => useSyncExternalStore(watchFocus, typing, () => false);

/** Whether the on-screen keyboard is up. iOS can go on reporting the smaller viewport once the keyboard is gone, so a
 * field has to have the focus too. */
export function useKeyboardUp() {
  const shrunk = useViewportShrunk();
  return useTyping() && shrunk;
}
