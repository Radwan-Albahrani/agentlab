// What every part of the service works with: the database, the clock, the cluster, and the queue's jobs.
import { hubUrls, type ClusterJson } from '@agentlab/platform/cluster';
import type { GrantOffer } from '@agentlab/core/docket';
import type { JobState, JobView } from '@agentlab/core/jobs';
import type { Logger } from '@agentlab/platform/log';
import type { Db } from './db/index.ts';
import type { DispatchData, NotifyData } from './jobs/defs.ts';

// The queue as the rest of the service sees it (jobs/queue.ts on BullMQ; a recorder in tests).
export interface Jobs {
  dispatch(data: DispatchData): Promise<void>;
  notify(data: NotifyData): Promise<void>;
  mergeOk(runId: string, by: string, delayMs: number): Promise<void>;
  undoMerge(runId: string): Promise<boolean>; // false: it already ran (too late to undo)
  linearPush(board: string, issue: string): Promise<void>;
  linearSchedule(board: string, on: boolean): Promise<void>;
  linearImport(board: string, person: string): Promise<string>; // the job's id
  linearRepair(board: string): Promise<string>; // the job's id ('' : one is already waiting)
  runStuck(runId: string, atMs: number): Promise<void>; // a look at `atMs` whether the queued run turned stuck
  ofIssue(issue: string): Promise<JobView[]>;
  list(state?: JobState): Promise<JobInfo[]>;
  find(id: string): Promise<JobInfo | undefined>;
  retry(id: string): Promise<boolean>; // false: it is not a failed job
  dismiss(id: string): Promise<boolean>;
  failedFor(agents: string[]): Promise<JobInfo[]>; // failed calls to these agents
  // every job in line or running for the board or its issues, cancelled as `by` (the queue's cancel); how many
  cancelFor(board: string, issues: string[], by: string): Promise<number>;
}

// A job and whom it is about: the issue, the agent it calls, the person it tells ('' : none).
export interface JobInfo {
  view: JobView;
  issue: string;
  agent: string;
  person: string;
  data: unknown; // the job's own data
}

export interface Ctx {
  db: Db;
  now: () => number;
  cluster: () => ClusterJson;
  jobs: Jobs;
  log: Logger;
}

// A change Docket refuses, with what to tell the person and, when one tap clears it, what to offer them; status 404
// also hides whether the thing exists.
export class DocketError extends Error {
  readonly status: number;
  readonly offer: GrantOffer | undefined;

  constructor(message: string, status = 400, offer?: GrantOffer) {
    super(message);
    this.name = 'DocketError';
    this.status = status;
    this.offer = offer;
  }
}

// A hub page as people reach it: its published port on the short tailnet name, else hub_domain over HTTPS.
export function hubLink(ctx: Ctx, path: string): string {
  return `${hubUrls(ctx.cluster()).url}${path}`;
}
