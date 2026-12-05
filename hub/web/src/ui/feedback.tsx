import { createToaster, Toaster } from 'liquid-glass-ui-sdk';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { FeedbackContext, type Confirm } from '../lib/feedback';
import { ConfirmDialog } from './Dialog';

/** Toasts (the kit's glass capsules, at the top where Safari's own bar never covers them) and the one confirm. */
export function FeedbackProvider({ children }: { children: ReactNode }) {
  const [toaster] = useState(() => createToaster<string>());
  const [ask, setAsk] = useState<(Confirm & { resolve: (ok: boolean) => void }) | null>(null);
  const toast = useCallback(
    (msg: string, bad = false, pending = false) => {
      // an error stays until it is dismissed: on a phone it is easily gone before it is read; a pending one gets no ✓
      toaster(msg, { type: bad ? 'error' : pending ? 'info' : 'success', duration: bad ? Infinity : 3200 });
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
  const undoable = useCallback(
    (msg: string, until: number, undo: () => Promise<string>, lead = 'Goes out in') => {
      const left = () => `${lead} ${Math.max(1, Math.ceil((until - Date.now()) / 1000))} s`;
      let tick = 0;
      const id = toaster(msg, {
        description: left(),
        duration: Infinity, // it closes when the hold ends, not on the kit's own (pausable) timer
        action: {
          label: 'Undo',
          onAction: async () => {
            try {
              toast(await undo());
            } catch (e) {
              toast((e as Error).message, true);
            }
          },
        },
        onDismiss: () => {
          clearInterval(tick);
        },
      });
      tick = window.setInterval(() => {
        if (Date.now() >= until) toaster.dismiss(id);
        else toaster.update(id, { description: left() });
      }, 250);
    },
    [toaster, toast],
  );
  const offer = useCallback(
    (msg: string, label: string, run: () => void, id: string) => {
      toaster(msg, { id, duration: Infinity, action: { label, onAction: run } });
    },
    [toaster],
  );
  const value = useMemo(() => ({ toast, confirm, undoable, offer }), [toast, confirm, undoable, offer]);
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
