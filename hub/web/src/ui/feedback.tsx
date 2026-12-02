import { createToaster, Toaster } from 'liquid-glass-ui-sdk';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { FeedbackContext, type Confirm } from '../lib/feedback';
import { ConfirmDialog } from './Dialog';

/** Toasts (the kit's glass capsules, at the top where Safari's own bar never covers them) and the one confirm. */
export function FeedbackProvider({ children }: { children: ReactNode }) {
  const [toaster] = useState(() => createToaster<string>());
  const [ask, setAsk] = useState<(Confirm & { resolve: (ok: boolean) => void }) | null>(null);
  const toast = useCallback(
    (msg: string, bad = false) => {
      // an error stays until it is dismissed: on a phone it is easily gone before it is read
      toaster(msg, { type: bad ? 'error' : 'success', duration: bad ? Infinity : 3200 });
    },
    [toaster],
  );
  const confirm = useCallback(
    (text: string, how: Omit<Confirm, 'text'>) =>
      new Promise<boolean>((resolve) => {
        setAsk({ ...how, text, resolve });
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
      <ConfirmDialog ask={ask} onAnswer={answer} />
      {/* it drops its name while empty, and agents read results from the page itself */}
      <Toaster toaster={toaster} data-agent-hidden />
    </FeedbackContext.Provider>
  );
}
