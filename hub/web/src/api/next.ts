import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { DECISION, DECLINE_WAIT, HOLD, type DecisionState } from '../lib/decision';
import { api, post } from './client';
import type * as T from './types';

// What the new hub changes, optimistically: the page shows the change at once and the hub is told after.

export interface Asked {
  companion: string;
  d: T.Decision;
}

export interface Decisions {
  stateOf: (id: string) => DecisionState;
  errorOf: (id: string) => string;
  send: (a: Asked) => Promise<void>;
  decline: (a: Asked) => void;
  startChange: (a: Asked) => void;
  cancelChange: (a: Asked) => void;
  submitChange: (a: Asked, text: string) => Promise<void>;
  undo: (a: Asked) => Promise<void>;
  retry: (a: Asked) => void;
}

/** The owner's decisions as state machines (lib/decision.ts), keyed by decision id. */
export function useDecisions(
  onSaid: (text: string, a: Asked, undo?: () => void) => void,
  onFailed: (why: string) => void,
): Decisions {
  const qc = useQueryClient();
  const [states, setStates] = useState<Record<string, DecisionState>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const live = useRef(states);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    live.current = states;
  }, [states]);
  useEffect(() => {
    const all = timers.current;
    return () => {
      for (const t of all.values()) clearTimeout(t);
    };
  }, []);

  const stateOf = useCallback((id: string) => states[id] ?? 'waiting', [states]);
  const move = useCallback((id: string, to: DecisionState) => {
    const from = live.current[id] ?? 'waiting';
    const next = { ...live.current, [id]: DECISION.to(from, to) };
    live.current = next;
    setStates(next);
  }, []);
  const refresh = useCallback(
    (name: string) =>
      Promise.all([
        qc.invalidateQueries({ queryKey: ['overview'] }),
        qc.invalidateQueries({ queryKey: ['companion', name] }),
        qc.invalidateQueries({ queryKey: ['nav'] }),
      ]),
    [qc],
  );
  const fail = useCallback(
    (id: string, e: unknown) => {
      const why = e instanceof Error ? e.message : String(e);
      setErrors((x) => ({ ...x, [id]: why }));
      move(id, 'failed');
      onFailed(why);
    },
    [move, onFailed],
  );

  const undo = useCallback(
    async ({ companion, d }: Asked) => {
      const now = live.current[d.id];
      if (now === 'declining') {
        clearTimeout(timers.current.get(d.id));
        move(d.id, 'waiting');
        return;
      }
      if (now !== 'held') return;
      clearTimeout(timers.current.get(d.id));
      move(d.id, 'undoing');
      try {
        await post(`/api/companions/${companion}/undo`, { id: d.id });
        move(d.id, 'waiting');
      } catch (e) {
        fail(d.id, e);
      }
    },
    [move, fail],
  );

  const send = useCallback(
    async (a: Asked) => {
      move(a.d.id, 'sending');
      try {
        await post(`/api/companions/${a.companion}/decide`, { id: a.d.id, approve: true });
        move(a.d.id, 'held');
        onSaid(a.d.yes || 'Sent', a, () => void undo(a));
        timers.current.set(
          a.d.id,
          setTimeout(() => {
            move(a.d.id, 'done');
            void refresh(a.companion);
          }, HOLD),
        );
      } catch (e) {
        fail(a.d.id, e);
      }
    },
    [move, fail, onSaid, undo, refresh],
  );

  const decline = useCallback(
    (a: Asked) => {
      move(a.d.id, 'declining');
      onSaid(a.d.no || 'Declined', a, () => void undo(a));
      timers.current.set(
        a.d.id,
        setTimeout(() => {
          move(a.d.id, 'deciding');
          post(`/api/companions/${a.companion}/decide`, { id: a.d.id, approve: false }).then(
            () => {
              move(a.d.id, 'done');
              void refresh(a.companion);
            },
            (e: unknown) => {
              fail(a.d.id, e);
            },
          );
        }, DECLINE_WAIT),
      );
    },
    [move, fail, onSaid, undo, refresh],
  );

  const submitChange = useCallback(
    async (a: Asked, text: string) => {
      move(a.d.id, 'submitting');
      try {
        const said = await post(`/api/companions/${a.companion}/change`, { id: a.d.id, text });
        move(a.d.id, 'done');
        onSaid(said, a);
        void refresh(a.companion);
      } catch (e) {
        fail(a.d.id, e);
      }
    },
    [move, fail, onSaid, refresh],
  );

  return {
    stateOf,
    errorOf: (id) => errors[id] ?? '',
    send,
    decline,
    startChange: (a) => {
      move(a.d.id, 'changing');
    },
    cancelChange: (a) => {
      move(a.d.id, 'waiting');
    },
    submitChange,
    undo,
    retry: (a) => {
      move(a.d.id, 'waiting');
    },
  };
}

/** What the hub's search finds for `words` (two letters at least), while `on`. */
export const useSearch = (words: string, on: boolean) =>
  useQuery({
    queryKey: ['search', words],
    queryFn: () => api.search(words),
    enabled: on && words.length >= 2,
    staleTime: 30_000,
  });

/** Puts an inbox row off until `until` (epoch s), or brings it back (0). */
export function useLater() {
  const qc = useQueryClient();
  return useCallback(
    async (key: string, until: number) => {
      await post('/api/inbox/snooze', { key, until });
      await qc.invalidateQueries({ queryKey: ['overview'] });
    },
    [qc],
  );
}

/** Turns one of a companion's channel features on or off (or sets its word): shown at once, put back on a refusal. */
export function useChannelFeature(companion: string) {
  const qc = useQueryClient();
  return useCallback(
    async (app: string, key: string, value: unknown) => {
      const query = ['companion', companion];
      const before = qc.getQueryData<T.Companion>(query);
      if (before)
        qc.setQueryData<T.Companion>(query, {
          ...before,
          apps: before.apps.map((a) =>
            a.id === app ? { ...a, features: a.features.map((f) => (f.key === key ? { ...f, value } : f)) } : a,
          ),
        });
      try {
        return await post(`/api/companions/${companion}/feature`, { app, key, value });
      } catch (e) {
        if (before) qc.setQueryData(query, before);
        throw e;
      } finally {
        void qc.invalidateQueries({ queryKey: query });
      }
    },
    [qc, companion],
  );
}

/** Sets one of a companion's settings (a switch or a choice): shown at once, put back on a refusal. */
export function useCompanionSetting(companion: string) {
  const qc = useQueryClient();
  return useCallback(
    async (key: string, value: unknown) => {
      const query = ['companion', companion];
      const before = qc.getQueryData<T.Companion>(query);
      if (before)
        qc.setQueryData<T.Companion>(query, {
          ...before,
          settings: before.settings?.map((f) => (f.key === key ? { ...f, value } : f)),
        });
      try {
        return await post(`/api/companions/${companion}/settings`, { key, value });
      } catch (e) {
        if (before) qc.setQueryData(query, before);
        throw e;
      } finally {
        void qc.invalidateQueries({ queryKey: query });
      }
    },
    [qc, companion],
  );
}

/** A companion action (restart, pause a channel…): resolves to the hub's word. */
export function useCompanionAction(companion: string) {
  const qc = useQueryClient();
  return useCallback(
    async (what: string, body: Record<string, unknown> = {}) => {
      const said = await post(`/api/companions/${companion}/${what}`, body);
      void qc.invalidateQueries({ queryKey: ['companion', companion] });
      return said;
    },
    [qc, companion],
  );
}

/** Restarts a container (an agent's, a companion's): resolves to the hub's word. */
export function useRestart() {
  const qc = useQueryClient();
  return useCallback(
    async (container: string) => {
      const said = await post('/api/services/restart', { name: container });
      void qc.invalidateQueries();
      return said;
    },
    [qc],
  );
}

/** Creates a Docket issue; the board is read again. Resolves to the new card. */
export function useCreateIssue() {
  const qc = useQueryClient();
  return useCallback(
    async (body: {
      board: string;
      title: string;
      body: string;
      status: string;
      priority: number;
      assignee: T.DocketActor | null;
      labels: string[];
    }) => {
      const reply = await api.docketAct('create-issue', {
        ...body,
        estimate: null,
        due: '',
        parent: '',
        project: '',
        linear: false,
      });
      void qc.invalidateQueries({ queryKey: ['docket'] });
      return reply;
    },
    [qc],
  );
}

/** One of Docket's changes on an issue (move, assign…), shown at once on the board, put back on a refusal. */
export function useIssueAct(board: string) {
  const qc = useQueryClient();
  return useCallback(
    async (path: string, body: Record<string, unknown>, shown?: (d: T.DocketBoard) => T.DocketBoard) => {
      const key = ['docket', 'board', board];
      const before = qc.getQueryData<T.DocketBoard>(key);
      if (shown && before) qc.setQueryData(key, shown(before));
      try {
        const reply = await api.docketAct(path, body);
        void qc.invalidateQueries({ queryKey: ['docket'] });
        return reply;
      } catch (e) {
        if (before) qc.setQueryData(key, before);
        throw e;
      }
    },
    [qc, board],
  );
}
