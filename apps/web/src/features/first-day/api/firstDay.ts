import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { get, post, postWord } from '@/shared/api/client';
import { every } from '@/shared/api/live';
import type { FirstDay, FirstDayStep, HubRepos } from '@agentlab/core/hub-first-day';

// the hub's change stream says nothing of a clone: while one runs (or a kit is made) the card asks on its own
const BUSY_MS = 2500;

const busy = (d: FirstDay | undefined) =>
  !!d?.repos?.adding.some((r) => r.state === 'queued' || r.state === 'cloning') || !!d?.qa?.kits.some((k) => k.making);

export const useFirstDay = () =>
  useQuery({
    queryKey: ['first-day'],
    queryFn: () => get<FirstDay>('/api/first-day'),
    refetchInterval: (q) => (busy(q.state.data) ? BUSY_MS : every(30_000)()),
  });

/** The repositories the agent's GitHub sign-in reaches, asked when the picker opens. */
export const useRepos = (agent: string) =>
  useQuery({
    queryKey: ['first-day-repos', agent],
    queryFn: () => get<HubRepos>(`/api/agents/${agent}/repos`),
    staleTime: 0,
  });

/** Skip, Add and Make: each shows what happened on the card. `add` and `make` resolve to why not ('' when done). */
export function useFirstDayActions() {
  const client = useQueryClient();
  const read = useCallback(() => client.invalidateQueries({ queryKey: ['first-day'] }), [client]);
  return {
    read,
    skip: useCallback(
      async (step: FirstDayStep) => {
        await post('/api/first-day/skip', { step });
        await read();
      },
      [read],
    ),
    add: useCallback(
      async (agent: string, repos: string[]) => {
        const why = await postWord(`/api/agents/${agent}/repos`, { repos });
        await read();
        return why;
      },
      [read],
    ),
    make: useCallback(
      async (agent: string, repo: string) => {
        const why = await postWord(`/api/agents/${agent}/qa-kits`, { action: 'make', repo });
        await read();
        return why;
      },
      [read],
    ),
  };
}
