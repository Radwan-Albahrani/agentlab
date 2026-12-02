import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { useFeedback } from '../lib/feedback';
import { api } from './client';
import type * as T from './types';

/** The agent's Docket, its owner's alone (the hub answers 403 to anyone else). */
export const useDocket = (agent: string) =>
  useQuery({ queryKey: ['docket', agent], queryFn: () => api.docket(agent), refetchInterval: 5000, retry: false });

/** One issue whole (its comments, history, companion runs, relations and sub-issues) while its panel is open; `ref`
 * is its id or its identifier. */
export const useDocketCard = (agent: string, ref: string | null) =>
  useQuery({
    queryKey: ['docket-card', agent, ref],
    queryFn: () => api.docketCard(agent, ref ?? ''),
    enabled: ref !== null,
    refetchInterval: 5000,
  });

/** How much is on someone's Docket (anyone who sees the agent): numbers only. */
export const useDocketCounts = (agent: string, on: boolean) =>
  useQuery({ queryKey: ['docket-counts', agent], queryFn: () => api.docketCounts(agent), enabled: on, refetchInterval: 15_000 });

/** Docket's MCP tools, the agent's connectors and who may call what, while the companions manager is open. */
export const useDocketMcp = (agent: string, on: boolean) =>
  useQuery({ queryKey: ['docket-mcp', agent], queryFn: () => api.docketMcp(agent), enabled: on, retry: false });

// what only the board's read counts for a card; an action's reply has the card alone
const BOARD_ONLY = { children: [0, 0] as [number, number], comments: 0, blocked: false };

/** The board with `card` (an action's reply) in place of its old copy, keeping what only the board counts. */
const withCard = (d: T.Docket, card: T.DocketCard): T.Docket => {
  const old = d.cards.find((c) => c.id === card.id);
  const merged = { ...BOARD_ONLY, ...old, ...card };
  return { ...d, cards: old ? d.cards.map((c) => (c.id === card.id ? merged : c)) : [...d.cards, merged] };
};

export interface ActOptions {
  shown?: (d: T.Docket) => T.Docket;
  issue?: { ref: string; shown: (i: T.DocketIssue) => T.DocketIssue }; // the open issue's change, shown at once
  quiet?: boolean;
  rethrow?: boolean;
}
export type DocketAct = (body: Record<string, unknown>, opts?: ActOptions) => Promise<T.DocketReply | null>;

/** Sends one of the owner's actions. `shown` changes the board at once (an optimistic move) and `issue` the open
 * issue (a new comment); both are put back when the agent refuses. The agent's word is toasted unless `quiet`.
 * Resolves to its reply, or null when it refused (said in a toast; `rethrow` rejects with it instead, for a caller
 * that says it itself). */
export function useDocketAct(agent: string): DocketAct {
  const qc = useQueryClient();
  const { toast } = useFeedback();
  return useCallback(
    async (body, opts = {}) => {
      const key = ['docket', agent];
      const issueKey = ['docket-card', agent, opts.issue?.ref];
      const before = qc.getQueryData<T.Docket>(key);
      const issueBefore = opts.issue ? qc.getQueryData<T.DocketIssue>(issueKey) : undefined;
      if (opts.shown && before) {
        await qc.cancelQueries({ queryKey: key });
        qc.setQueryData(key, opts.shown(before));
      }
      if (opts.issue && issueBefore) {
        await qc.cancelQueries({ queryKey: issueKey });
        qc.setQueryData(issueKey, opts.issue.shown(issueBefore));
      }
      try {
        const reply = await api.docketAct(agent, body);
        if (!opts.quiet && reply.message) toast(reply.message);
        const card = reply.card;
        if (card && body.op !== 'archive') qc.setQueryData<T.Docket>(key, (d) => d && withCard(d, card));
        void qc.invalidateQueries({ queryKey: key });
        void qc.invalidateQueries({ queryKey: ['docket-card', agent] });
        void qc.invalidateQueries({ queryKey: ['docket-mcp', agent] });
        return reply;
      } catch (e) {
        if (opts.shown && before) qc.setQueryData(key, before);
        if (opts.issue && issueBefore) qc.setQueryData(issueKey, issueBefore);
        if (opts.rethrow) throw e;
        toast((e as Error).message, true);
        return null;
      }
    },
    [qc, toast, agent],
  );
}
