import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { get, postFor } from '@/shared/api/client';
import { every } from '@/shared/api/live';
import { useFeedback } from '@/shared/hooks/feedback';
import type { ChatCleanup } from '@agentlab/core/chat-cleanup';

const key = (agent: string) => ['chat-cleanup', agent];

/** Which chat cleanups the agent's owner turned on. */
export const useChatCleanup = (agent: string, enabled = true) =>
  useQuery({
    queryKey: key(agent),
    queryFn: () => get<ChatCleanup>(`/api/agents/${agent}/chat-cleanup`),
    refetchInterval: every(60_000),
    enabled,
  });

interface Tap {
  which: keyof ChatCleanup;
  on: boolean;
}

/** Flips one switch: shown at once, and saved after the taps before it, each send being what the hub last confirmed plus
 * that one tap, so quick taps lose none and a refused one never goes with a later send. */
export function useSaveChatCleanup(agent: string): (which: keyof ChatCleanup, on: boolean) => void {
  const qc = useQueryClient();
  const { toast } = useFeedback();
  const confirmed = ['chat-cleanup-confirmed', agent];
  const pending = () => qc.isMutating({ mutationKey: key(agent) });
  const show = (which: keyof ChatCleanup, on: boolean) => {
    qc.setQueryData<ChatCleanup>(key(agent), (now) => now && { ...now, [which]: on });
  };
  const { mutate } = useMutation({
    mutationKey: key(agent),
    scope: { id: `chat-cleanup:${agent}` }, // one send at a time, in the order tapped
    mutationFn: ({ which, on }: Tap) =>
      postFor<ChatCleanup>(`/api/agents/${agent}/chat-cleanup`, {
        ...qc.getQueryData<ChatCleanup>(confirmed),
        [which]: on,
      }),
    onSuccess: (saved) => {
      qc.setQueryData(confirmed, saved);
      // an earlier send's answer doesn't know the taps after it
      if (pending() === 1) qc.setQueryData(key(agent), saved);
    },
    onError: (e, { which, on }) => {
      show(which, !on);
      toast(e.message, true);
      if (pending() === 1) void qc.invalidateQueries({ queryKey: key(agent) });
    },
  });
  return useCallback(
    (which, on) => {
      void qc.cancelQueries({ queryKey: key(agent) }); // a read on its way still has the old switches
      if (!qc.isMutating({ mutationKey: key(agent) }))
        qc.setQueryData(['chat-cleanup-confirmed', agent], qc.getQueryData(key(agent)));
      qc.setQueryData<ChatCleanup>(key(agent), (now) => now && { ...now, [which]: on });
      mutate({ which, on });
    },
    [agent, qc, mutate],
  );
}
