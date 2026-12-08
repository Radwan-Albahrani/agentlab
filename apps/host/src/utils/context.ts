// What every part of the host works with: the cluster as it is now, its folders, a command runner, the activity log
// and the host queue.
import type { ClusterJson } from '@agentlab/platform/cluster';
import type { Event, Manage } from '@agentlab/core/host';
import type { Logger } from '@agentlab/platform/log';
import { Context } from 'effect';
import type { Run } from './run.ts';
import type { Paths } from './settings.ts';
import type { WatchFolder } from './watch-folder.ts';

// The activity log as the parts of the host use it; the events feature is its one writer.
export interface EventSink {
  record: (kind: string, title: string, detail?: string, ok?: boolean) => void;
  list: (kinds?: readonly string[], limit?: number) => Event[]; // newest first
  trim: () => void;
}

export interface JobRef {
  queue: string;
  id: string;
}

// Work handed to the host queue from the checks and the API (jobs/enqueue.ts).
export interface Enqueue {
  manage: (job: Manage, by: string) => Promise<JobRef>;
  convert: (disk: string, by: string) => Promise<JobRef>;
  janitor: (why: string) => Promise<JobRef>;
  joinNetworks: (fix: NetworkFixData) => Promise<JobRef>;
}

export interface NetworkFixData {
  container: string;
  service: string;
  connect: string[];
  disconnect: string[];
  agent: string;
}

// A short notice for agents' T3 chats: agent ids, or the host agent's.
export interface Tell {
  agents: string[];
  text: string;
}

// How a worktree is used, by the chats T3 keeps on it.
export interface WorktreeUse {
  running: boolean; // a chat on it has a run without an end, or a usage limit paused it lately
  open: number; // its chats not archived or deleted
  last: number; // epoch s its open chats last started or ended a run (their creation when none ran)
}

// What the host asks of the agents' T3 (only Accounts is meant to reach it, so these are two ports until its runtime
// facade takes them over; main.ts plugs in the code that still does).
export interface T3Ports {
  tell: (host: Host, tell: Tell) => Promise<void>; // the notice in each agent's most recently active chat
  worktreeUse: (db: string, now: number) => Map<string, WorktreeUse> | undefined; // by worktree path; undefined: no database
}

export interface Host {
  readonly paths: Paths;
  readonly store: WatchFolder;
  readonly events: EventSink;
  readonly cluster: () => ClusterJson; // re-read when cluster.json changes; a broken file keeps the last good one
  readonly run: Run;
  readonly log: Logger;
  readonly agentctl: string; // the launcher, cli/agentctl
  readonly secretsMap: string; // secrets-map.json
  readonly enqueue: Enqueue;
  readonly t3: T3Ports;
}

// The host as an Effect service, provided once at main for every feature's layer.
export class HostContext extends Context.Service<HostContext, Host>()('agentlab/host/HostContext') {}

// The cluster's agents that have a folder, as the checks use them.
export function agentsOf(host: Host): ClusterJson['agents'] {
  return host.cluster().agents.filter((a) => a.id && a.path);
}
