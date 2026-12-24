import { useCallback, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router';
import { useTogglePresenting } from '@/shared/api/queries';

const TAP_GAP_MS = 600; // between two taps of the three

/** Presenting on/off without any trace on screen: Alt+Shift+P, or three taps in a row on the logo or a screen's large
 * title (the returned handler). The taps are counted here: iOS says every tap is the first. */
export function usePresentingSwitch() {
  const togglePresenting = useTogglePresenting();
  const navigate = useNavigate();
  const taps = useRef({ count: 0, at: 0 });
  const toggle = useCallback(async () => {
    const displayVisible = await togglePresenting();
    if (!displayVisible) void navigate('/');
  }, [togglePresenting, navigate]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && e.shiftKey && e.code === 'KeyP') {
        e.preventDefault();
        void toggle();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [toggle]);

  return useCallback(
    (e: { timeStamp: number; preventDefault: () => void }) => {
      e.preventDefault();
      const count = e.timeStamp - taps.current.at <= TAP_GAP_MS ? taps.current.count + 1 : 1;
      taps.current = { count: count === 3 ? 0 : count, at: e.timeStamp };
      if (count === 3) void toggle();
    },
    [toggle],
  );
}
