import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, post } from './client';
import { changing } from '../lib/channels';
import { every } from './live';
import type * as T from './types';
import type { AccountsPage } from './types';

/** Refetches the companion's page every second while `on`; `giveUp` runs after 30 s. */
export function useCompanionPoll(name: string, on: boolean, giveUp: () => void) {
  const qc = useQueryClient();
  const latest = useRef(giveUp);
  useEffect(() => {
    latest.current = giveUp;
  });
  useEffect(() => {
    if (!on) return;
    const poll = setInterval(() => {
      void qc.invalidateQueries({ queryKey: ['companion', name] });
    }, 1000);
    const stop = setTimeout(() => {
      latest.current();
    }, 30_000);
    return () => {
      clearInterval(poll);
      clearTimeout(stop);
    };
  }, [on, qc, name]);
}

/** Asks a companion to re-read its chat channels (at most every 15 s), then polls until the list changes (max 30 s). */
export function useChannelsRefresh(name: string, channels: { id: string }[]): [boolean, () => void] {
  const ids = channels.map((c) => c.id).join(',');
  const [waiting, setWaiting] = useState<string | null>(null);
  const last = useRef(0);
  const refreshing = waiting !== null && waiting === ids;
  useCompanionPoll(name, refreshing, () => {
    setWaiting(null);
  });
  return [
    refreshing,
    () => {
      if (Date.now() - last.current < 15_000) return;
      last.current = Date.now();
      post(`/api/companions/${name}/channels`).then(
        () => {
          setWaiting(ids);
        },
        () => {
          setWaiting(null);
        },
      );
    },
  ];
}

/** How old (seconds) the companion's PR list may be before opening the tab asks for a fresh one: the companion re-reads
 * it every 2 minutes on its own (bot/reviews.py PULLS_EVERY), so this only bites when it was down. */
const PULLS_STALE = 300;

/** Shows the companion's PR list as it is, asking for a fresh one on open only when it is stale; Refresh asks, then
 * polls until a list newer than `at` arrives (max 30 s). */
export function usePullsRefresh(name: string, at: number): [boolean, () => void] {
  const [opened] = useState(at);
  const [waiting, setWaiting] = useState<number | null>(null);
  const ask = useCallback(
    (before: number) => {
      post(`/api/companions/${name}/pulls`).then(
        () => {
          setWaiting(before);
        },
        () => {
          setWaiting(null);
        },
      );
    },
    [name],
  );
  useEffect(() => {
    if (Date.now() / 1000 - opened > PULLS_STALE) ask(opened);
  }, [ask, opened]);
  const refreshing = waiting !== null && at <= waiting;
  useCompanionPoll(name, refreshing, () => {
    setWaiting(null);
  });
  return [
    refreshing,
    () => {
      ask(at);
    },
  ];
}

export const useNav = () => useQuery({ queryKey: ['nav'], queryFn: api.nav });
export const useOverview = () => useQuery({ queryKey: ['overview'], queryFn: api.overview, refetchInterval: every(6000) });
/** What every agent is doing right now: cheap on the hub (local reads), so it's fresh within seconds. */
export const useNowBoard = () => useQuery({ queryKey: ['now'], queryFn: api.now, refetchInterval: every(3000) });
/** A page of the whole activity feed under one filter. */
export const useActivity = (show: T.ActivityFilter, page: number) =>
  useQuery({
    queryKey: ['activity', show, page],
    queryFn: () => api.activity(show, page),
    refetchInterval: every(6000),
    placeholderData: keepPreviousData,
  });
/** What the site search finds besides pages (two letters or more). */
export const useFound = (q: string) =>
  useQuery({
    queryKey: ['search', q],
    queryFn: () => api.search(q),
    enabled: q.trim().length >= 2,
    refetchInterval: false, // what it finds is looked up once per search
    staleTime: 30_000,
    placeholderData: keepPreviousData,
  });
export const useAgents = () => useQuery({ queryKey: ['agents'], queryFn: api.agents });
export const useAgent = (name: string) =>
  useQuery({ queryKey: ['agent', name], queryFn: () => api.agent(name), refetchInterval: every(6000) });
export const useCompanion = (name: string) =>
  useQuery({ queryKey: ['companion', name], queryFn: () => api.companion(name), refetchInterval: every(5000) });
/** The viewer's channels: every 2 s while one is on its way somewhere or a WhatsApp code was `asked` for. */
export function useChannels(asked = false) {
  const fast = every(2000);
  const slow = every(6000);
  return useQuery({
    queryKey: ['channels'],
    queryFn: api.channels,
    refetchInterval: (q) => (asked || changing(q.state.data) ? fast() : slow()),
  });
}
export const useDevices = (name: string) => useQuery({ queryKey: ['devices', name], queryFn: () => api.devices(name) });
export const useNudges = (name: string) =>
  useQuery({ queryKey: ['nudges', name], queryFn: () => api.nudges(name), refetchInterval: every(15_000) });
export const useCompanionCases = (name: string, show: string, limit: number) =>
  useQuery({
    queryKey: ['companion-cases', name, show, limit],
    queryFn: () => api.companionCases(name, show, limit),
    refetchInterval: every(5000),
    placeholderData: keepPreviousData,
  });
export const useCompanionTasks = (name: string, f: T.TaskQuery) =>
  useQuery({
    queryKey: ['companion-tasks', name, f],
    queryFn: () => api.companionTasks(name, f),
    refetchInterval: every(5000),
    placeholderData: keepPreviousData,
  });
/** One task (a case) whole, for its own page. */
export const useCompanionTask = (name: string, id: string) =>
  useQuery({
    queryKey: ['companion-task', name, id],
    queryFn: () => api.companionTask(name, id),
    refetchInterval: every(15_000),
  });
/** A task whole: a brief one's ledger and conversation, fetched only while it is shown (the page's own copy otherwise). */
export function useWholeTask<K extends T.Task>(name: string, t: K): K {
  const query = useQuery({
    queryKey: ['companion-task', name, t.id],
    queryFn: () => api.companionTask(name, t.id),
    enabled: !!t.brief,
    refetchInterval: every(15_000),
  });
  return t.brief && query.data ? { ...t, items: query.data.items, conversation: query.data.conversation, brief: false } : t;
}
export const useCompanionSecrets = (name: string) =>
  useQuery({ queryKey: ['companion-secrets', name], queryFn: () => api.companionSecrets(name) });
export const useCompanionRouting = (name: string) =>
  useQuery({ queryKey: ['companion-routing', name], queryFn: () => api.companionRouting(name) });

/** The routing dry run for an example (and an unsaved rule in it), asked again once the example has stayed the same
 * for a quarter second. */
export function useRoutingTry(name: string, example: Record<string, unknown>) {
  const shown = JSON.stringify(example);
  const [asked, setAsked] = useState(shown);
  useEffect(() => {
    const t = setTimeout(() => {
      setAsked(shown);
    }, 250);
    return () => {
      clearTimeout(t);
    };
  }, [shown]);
  return useQuery({
    queryKey: ['companion-routing-try', name, asked],
    queryFn: () => api.companionRoutingTry(name, JSON.parse(asked) as Record<string, unknown>),
    placeholderData: keepPreviousData,
    retry: false,
  });
}
export const useCompanionInstructions = (name: string) =>
  useQuery({ queryKey: ['companion-instructions', name], queryFn: () => api.companionInstructions(name) });
/** The QR code or pairing code linking your phone, re-read every 2 s while the card asks for it (`on`). */
export const useWhatsappLink = (name: string, on: boolean) =>
  useQuery({
    queryKey: ['whatsapp-link', name],
    queryFn: () => api.whatsappLink(name),
    enabled: on,
    refetchInterval: on ? 2000 : false,
    retry: false,
  });
export const useCompanionLogs = (name: string) =>
  useQuery({ queryKey: ['companion-logs', name], queryFn: () => api.companionLogs(name), refetchInterval: 5000 });
export const useServices = () => useQuery({ queryKey: ['services'], queryFn: api.services });
export const useConfigs = () => useQuery({ queryKey: ['configs'], queryFn: api.configs });
export const useStorage = () => useQuery({ queryKey: ['storage'], queryFn: api.storage });
/** Quick while a cleanup job waits or runs, so its state drives the page; slow otherwise. */
export const useCleanup = () =>
  useQuery({ queryKey: ['cleanup'], queryFn: api.cleanup, refetchInterval: (q) => (q.state.data?.running ? 2000 : 30_000) });
const going = (s: T.JobState) => s === 'active' || s === 'cancelling'; // a cancelling one shows cancelled soon
const running = (d: T.JobsPage | undefined) => !!d?.jobs.some((j) => going(j.state));
export const useJobs = () =>
  useQuery({ queryKey: ['jobs'], queryFn: api.jobs, refetchInterval: (q) => (running(q.state.data) ? 3000 : 15_000) });
export const useJob = (ref: { source: string; queue: string; id: string } | null) =>
  useQuery({
    queryKey: ['job', ref?.source, ref?.queue, ref?.id],
    queryFn: () => api.job(ref?.source ?? '', ref?.queue ?? '', ref?.id ?? ''),
    enabled: ref !== null,
    refetchInterval: (q) => (q.state.data && going(q.state.data.job.state) ? 2000 : 15_000),
  });
const working = (m: T.Manage | undefined) => !!m?.jobs.some((j) => j.state === 'queued' || j.state === 'running');
export const useManage = () =>
  useQuery({ queryKey: ['manage'], queryFn: api.manage, refetchInterval: (q) => (working(q.state.data) ? 1500 : 10_000) });
export const useJobLog = (id: string | null, live: boolean) =>
  useQuery({
    queryKey: ['job-log', id],
    queryFn: () => api.jobLog(id ?? ''),
    enabled: id !== null,
    refetchInterval: live ? 1000 : false,
  });
export const useSecrets = () => useQuery({ queryKey: ['secrets'], queryFn: api.secrets });
export const useNotifications = () => useQuery({ queryKey: ['notifications'], queryFn: api.notifications });
export const useDisplay = () => useQuery({ queryKey: ['display'], queryFn: api.display });

/** Never refetches, so an open edit isn't overwritten. */
export const useConfigFile = (id: string) =>
  useQuery({ queryKey: ['config', id], queryFn: () => api.config(id), refetchInterval: false });

const signingIn = (p: AccountsPage) =>
  [...p.ai, p.github, ...(p.pool?.flows ?? [])].some((f) => f.active) || p.connectors.some((c) => c.flow?.active);

export const useAccounts = (name: string) =>
  useQuery({
    queryKey: ['accounts', name],
    queryFn: () => api.accounts(name),
    refetchInterval: (q) => (q.state.data && signingIn(q.state.data) ? 2000 : 15_000),
  });

// Revealed secret values are never kept in the cache.
const revealed = { refetchInterval: false, staleTime: 0, gcTime: 0 } as const;

export const useSecretValue = (name: string | null) =>
  useQuery({ queryKey: ['secret', name], queryFn: () => api.secretValue(name ?? ''), enabled: name !== null, ...revealed });

export const useSecretVersions = (name: string | null) =>
  useQuery({ queryKey: ['secret-versions', name], queryFn: () => api.secretVersions(name ?? ''), enabled: name !== null });

export const useEnvValue = (agent: string, key: string, shown: boolean) =>
  useQuery({ queryKey: ['env', agent, key], queryFn: () => api.envValue(agent, key), enabled: shown, ...revealed });

/** Polls a container's log tail each second until one newer than `since` arrives. */
export const useLogsTail = (name: string | null, since: number) =>
  useQuery({
    queryKey: ['logs', name, since],
    queryFn: () => api.logs(name ?? ''),
    enabled: name !== null,
    refetchInterval: (q) => ((q.state.data?.at ?? 0) >= since - 1 ? false : 1000),
    gcTime: 0,
  });

/** Answers one of a companion's decisions: `sent` runs once the hub has it, then the companion's page refreshes;
 * rejects with the hub's reason. */
export function useDecide(name: string) {
  const qc = useQueryClient();
  return useCallback(
    async (id: string, approve: boolean, sent: () => void) => {
      await post(`/api/companions/${name}/decide`, { id, approve });
      sent();
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['companion', name] }),
        qc.invalidateQueries({ queryKey: ['overview'] }),
      ]);
    },
    [qc, name],
  );
}

/** Puts an inbox row off until `until` (epoch s), or brings it back (0); resolves to the hub's word. */
export function useSnooze() {
  const qc = useQueryClient();
  return useCallback(
    async (key: string, until: number) => {
      const said = await post('/api/inbox/snooze', { key, until });
      await qc.invalidateQueries({ queryKey: ['overview'] });
      return said;
    },
    [qc],
  );
}

/** Takes back an approval the hub still holds (UNDO_MS); resolves to the hub's word, rejects once it has gone. */
/** Schedules a nudge cancelled with "Don't continue" again (its Undo); resolves to what the hub said. */
export function useRestoreNudge(agent: string) {
  const qc = useQueryClient();
  return useCallback(
    async (run: string) => {
      const said = await post(`/api/agents/${agent}/nudges/restore`, { run });
      await qc.invalidateQueries({ queryKey: ['nudges', agent] });
      return said;
    },
    [agent, qc],
  );
}

export function useUndo(name: string) {
  return useCallback((id: string) => post(`/api/companions/${name}/undo`, { id }), [name]);
}

/** Sends a one-line "change it" back to the companion instead of a yes or no. */
export function useChangeIt(name: string) {
  const qc = useQueryClient();
  return useCallback(
    async (id: string, text: string) => {
      const said = await post(`/api/companions/${name}/change`, { id, text });
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['companion', name] }),
        qc.invalidateQueries({ queryKey: ['overview'] }),
      ]);
      return said;
    },
    [qc, name],
  );
}

/** Toggles presenting; resolves to whether the Display screen is still reachable. */
export function useTogglePresenting() {
  const qc = useQueryClient();
  return useCallback(async () => {
    await post('/api/display/presenting', { toggle: true });
    await qc.invalidateQueries();
    const nav = await qc.query({ queryKey: ['nav'], queryFn: api.nav });
    return nav.display;
  }, [qc]);
}
