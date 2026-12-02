import { useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { useFeedback, type Confirm } from '../lib/feedback';
import { post } from './client';

/** POST with optional confirm, toast the result, refresh all data; resolves true on success. */
export function useAct() {
  const { toast, confirm } = useFeedback();
  const qc = useQueryClient();
  return useCallback(
    async (url: string, body: Record<string, unknown> = {}, opts: { confirm?: Confirm | null; quiet?: boolean } = {}) => {
      if (opts.confirm && !(await confirm(opts.confirm.text, opts.confirm))) return false;
      try {
        const msg = await post(url, body);
        if (!opts.quiet) toast(msg);
        await qc.invalidateQueries();
        return true;
      } catch (e) {
        toast((e as Error).message, true);
        return false;
      }
    },
    [toast, confirm, qc],
  );
}
