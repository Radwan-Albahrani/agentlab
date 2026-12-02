import { createToaster, Toaster } from 'liquid-glass-ui-sdk';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { FeedbackContext } from '../lib/feedback';
import { ConfirmDialog } from './Dialog';

/** Toasts (the kit's glass capsules, at the top where Safari's own bar never covers them) and the one confirm. */
export function FeedbackProvider({ children }: { children: ReactNode }) {
  const [toaster] = useState(() => createToaster<string>());
  const [ask, setAsk] = useState<{ text: string; resolve: (ok: boolean) => void } | null>(null);
  const toast = useCallback(
    (msg: string, bad = false) => {
      toaster(msg, { type: bad ? 'error' : 'success', duration: bad ? 6000 : 3200 });
    },
    [toaster],
  );
  const confirm = useCallback(
    (text: string) =>
      new Promise<boolean>((resolve) => {
        setAsk({ text, resolve });
      }),
    [],
  );
  const value = useMemo(() => ({ toast, confirm }), [toast, confirm]);
  const answer = (ok: boolean) => {
    ask?.resolve(ok);
    setAsk(null);
  };
  return (
    <FeedbackContext.Provider value={value}>
      {children}
      <ConfirmDialog text={ask?.text ?? null} onAnswer={answer} />
      {/* it drops its name while empty, and agents read results from the page itself */}
      <Toaster toaster={toaster} data-agent-hidden />
    </FeedbackContext.Provider>
  );
}
