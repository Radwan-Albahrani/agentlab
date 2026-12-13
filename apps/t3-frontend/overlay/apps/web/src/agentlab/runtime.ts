import { useEffect, useState, useSyncExternalStore } from 'react';
import { needsCount, parseConfig, parseThreadLinks, type AgentlabConfig, type ThreadLink } from './bridge.logic';

export interface AgentlabState {
  config: AgentlabConfig | null | undefined; // undefined while /agentlab.json loads, null when it is missing
  reachable: boolean | null; // whether the hub answered the last time it was asked; null before the first answer
  needs: number | null; // the hub's Needs-you count
}

const POLL_MS = 60_000;
// a hub that does not answer (a tailnet that is down drops packets) is unreachable after this
const ASK_MS = 8_000;

let state: AgentlabState = { config: undefined, reachable: null, needs: null };
let loading: Promise<void> | null = null;
let users = 0;
let stop: (() => void) | null = null;
const listeners = new Set<() => void>();

function update(next: Partial<AgentlabState>): void {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

function loadConfig(): Promise<void> {
  loading ??= fetch('/agentlab.json', { cache: 'no-store' })
    .then((response) => (response.ok ? response.json() : null))
    .then(
      (json: unknown) => update({ config: parseConfig(json) }),
      () => update({ config: null }),
    );
  return loading;
}

async function refreshNeeds(): Promise<void> {
  if (state.config === null) {
    loading = null; // a config that was missing is asked for again
    await loadConfig();
  }
  const hub = state.config?.hub;
  if (!hub) return;
  try {
    const response = await fetch(`${hub}/api/nav`, { credentials: 'omit', signal: AbortSignal.timeout(ASK_MS) });
    const count = response.ok ? needsCount(await response.json()) : null;
    update(count === null ? { reachable: false } : { reachable: true, needs: count });
  } catch {
    update({ reachable: false });
  }
}

function start(): void {
  void loadConfig().then(refreshNeeds);
  const timer = setInterval(() => void refreshNeeds(), POLL_MS);
  const onFocus = () => void refreshNeeds();
  window.addEventListener('focus', onFocus);
  stop = () => {
    clearInterval(timer);
    window.removeEventListener('focus', onFocus);
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (users++ === 0) start();
  return () => {
    listeners.delete(listener);
    if (--users === 0) stop?.();
  };
}

/** The hub's config, reachability and Needs-you count; the first user starts the 60 s and on-focus refresh. */
export function useAgentlabState(): AgentlabState {
  return useSyncExternalStore(subscribe, () => state);
}

/** The hub says it is reachable (its frame answered) or that its count changed. */
export function setHubSignal(signal: Partial<Pick<AgentlabState, 'needs' | 'reachable'>>): void {
  update(signal);
}

const threadLinks = new Map<string, { at: number; links: ThreadLink[] }>();
const THREAD_TTL_MS = 60_000;

/** The Docket issue and companion task the hub knows a thread by (none while unknown or when the hub does not). */
export function useAgentlabThreadLinks(threadId: string): ThreadLink[] {
  const { config } = useAgentlabState();
  const hub = config?.hub;
  const [links, setLinks] = useState<ThreadLink[]>([]);
  useEffect(() => {
    if (!hub) return;
    const cached = threadLinks.get(`${hub}\n${threadId}`);
    if (cached && Date.now() - cached.at < THREAD_TTL_MS) {
      setLinks(cached.links);
      return;
    }
    let live = true;
    const url = `${hub}/api/t3/thread?thread=${encodeURIComponent(threadId)}`;
    fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(ASK_MS) })
      .then((response) => (response.ok ? response.json() : null))
      .then((json: unknown) => {
        const found = parseThreadLinks(json);
        threadLinks.set(`${hub}\n${threadId}`, { at: Date.now(), links: found });
        if (live) setLinks(found);
      })
      .catch(() => {
        if (live) setLinks([]);
      });
    return () => {
      live = false;
    };
  }, [hub, threadId]);
  return links;
}
