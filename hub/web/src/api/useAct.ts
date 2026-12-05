import { useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { useFeedback, type Confirm } from '../lib/feedback';
import { post } from './client';

/** POST with optional confirm, toast the result, refresh all data; resolves true on success. `refused` takes a
 * refusal's reason instead of the toast, for a form that shows it beside its fields. */
export function useAct() {
  const { toast, confirm } = useFeedback();
  const qc = useQueryClient();
  return useCallback(
    async (
      url: string,
      body: Record<string, unknown> = {},
      opts: { confirm?: Confirm | null; quiet?: boolean; refused?: (why: string) => void } = {},
    ) => {
      if (opts.confirm && !(await confirm(opts.confirm.text, opts.confirm))) return false;
      try {
        const msg = await post(url, body);
        if (!opts.quiet) toast(msg);
        await qc.invalidateQueries();
        return true;
      } catch (e) {
        if (opts.refused) opts.refused((e as Error).message);
        else toast((e as Error).message, true);
        return false;
      }
    },
    [toast, confirm, qc],
  );
}
