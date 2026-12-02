import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { useFeedback } from '../lib/feedback';
import { api } from './client';
import type * as T from './types';

/** The agent's Docket, its owner's alone (the hub answers 403 to anyone else). */
export const useDocket = (agent: string) =>
  useQuery({ queryKey: ['docket', agent], queryFn: () => api.docket(agent), refetchInterval: 5000, retry: false });

/** One card whole, with its history, while its sheet is open. */
export const useDocketCard = (agent: string, id: string | null) =>
  useQuery({
    queryKey: ['docket-card', agent, id],
    queryFn: () => api.docketCard(agent, id ?? ''),
    enabled: id !== null,
    refetchInterval: 5000,
  });

/** How much is on someone's Docket (anyone who sees the agent): numbers only. */
export const useDocketCounts = (agent: string, on: boolean) =>
  useQuery({ queryKey: ['docket-counts', agent], queryFn: () => api.docketCounts(agent), enabled: on, refetchInterval: 15_000 });

/** Sends one of the owner's actions. `shown` changes the board at once (an optimistic move) and is put back when the
 * agent refuses; the agent's word is toasted unless `quiet`. Resolves to its reply, or null when it refused (said in
 * a toast; `rethrow` rejects with it instead, for a caller that says it itself). */
export function useDocketAct(agent: string) {
  const qc = useQueryClient();
  const { toast } = useFeedback();
  return useCallback(
    async (
      body: Record<string, unknown>,
      opts: { shown?: (d: T.Docket) => T.Docket; quiet?: boolean; rethrow?: boolean } = {},
    ): Promise<T.DocketReply | null> => {
      const key = ['docket', agent];
      const before = qc.getQueryData<T.Docket>(key);
      if (opts.shown && before) {
        await qc.cancelQueries({ queryKey: key });
        qc.setQueryData(key, opts.shown(before));
      }
      try {
        const reply = await api.docketAct(agent, body);
        if (!opts.quiet) toast(reply.message);
        const card = reply.card;
        if (card && body.op !== 'archive')
          qc.setQueryData<T.Docket>(
            key,
            (d) =>
              d && {
                ...d,
                cards: d.cards.some((c) => c.id === card.id)
                  ? d.cards.map((c) => (c.id === card.id ? card : c))
                  : [...d.cards, card],
              },
          );
        void qc.invalidateQueries({ queryKey: key });
        void qc.invalidateQueries({ queryKey: ['docket-card', agent] });
        return reply;
      } catch (e) {
        if (opts.shown && before) qc.setQueryData(key, before);
        if (opts.rethrow) throw e;
        toast((e as Error).message, true);
        return null;
      }
    },
    [qc, toast, agent],
  );
}
