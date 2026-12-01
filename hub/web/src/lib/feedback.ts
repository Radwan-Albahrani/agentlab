import { createContext, useContext } from 'react';

/** Toasts and confirmations (ui/feedback's FeedbackProvider shows them); here so src/api's useAct can use them. */
export interface Feedback {
  toast: (msg: string, bad?: boolean) => void;
  confirm: (text: string) => Promise<boolean>;
}

export const FeedbackContext = createContext<Feedback | null>(null);

export function useFeedback(): Feedback {
  const f = useContext(FeedbackContext);
  if (!f) throw new Error('useFeedback outside FeedbackProvider');
  return f;
}
