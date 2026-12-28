import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { get, postFor } from '@/shared/api/client';
import { every } from '@/shared/api/live';
import { useFeedback } from '@/shared/hooks/feedback';
import type { ChatCleanup } from '@agentlab/core/chat-cleanup';
import { applyChange, undoChange, type CleanupChange } from '@/features/cleanup/utils/chatCleanup';

const key = (agent: string) => ['chat-cleanup', agent];

/** What the agent's owner lets the chat cleanup do. */
export const useChatCleanup = (agent: string, enabled = true) =>
  useQuery({
    queryKey: key(agent),
    queryFn: () => get<ChatCleanup>(`/api/agents/${agent}/chat-cleanup`),
    refetchInterval: every(60_000),
    enabled,
  });

/** Saves one change: shown at once, and sent after the changes before it, each send being what the hub last confirmed
 * plus that one change, so quick saves lose none and a refused one never goes with a later send. */
export function useSaveChatCleanup(agent: string): (change: CleanupChange) => void {
  const qc = useQueryClient();
  const { toast } = useFeedback();
  const confirmed = ['chat-cleanup-confirmed', agent];
  const pending = () => qc.isMutating({ mutationKey: key(agent) });
  const { mutate } = useMutation({
    mutationKey: key(agent),
    scope: { id: `chat-cleanup:${agent}` }, // one send at a time, in the order made
    mutationFn: (change: CleanupChange) => {
      const was = qc.getQueryData<ChatCleanup>(confirmed);
      return postFor<ChatCleanup>(`/api/agents/${agent}/chat-cleanup`, was && applyChange(was, change));
    },
    onSuccess: (saved) => {
      qc.setQueryData(confirmed, saved);
      // an earlier send's answer doesn't know the changes after it
      if (pending() === 1) qc.setQueryData(key(agent), saved);
    },
    onError: (e, change) => {
      const was = qc.getQueryData<ChatCleanup>(confirmed);
      qc.setQueryData<ChatCleanup>(key(agent), (now) => now && was && undoChange(now, was, change));
      toast(e.message, true);
      if (pending() === 1) void qc.invalidateQueries({ queryKey: key(agent) });
    },
  });
  return useCallback(
    (change) => {
      void qc.cancelQueries({ queryKey: key(agent) }); // a read on its way still has the old setting
      if (!qc.isMutating({ mutationKey: key(agent) }))
        qc.setQueryData(['chat-cleanup-confirmed', agent], qc.getQueryData(key(agent)));
      qc.setQueryData<ChatCleanup>(key(agent), (now) => now && applyChange(now, change));
      mutate(change);
    },
    [agent, qc, mutate],
  );
}
