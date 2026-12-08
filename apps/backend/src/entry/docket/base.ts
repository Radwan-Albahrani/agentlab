// What every part of the service is built on: the database, the clock, the cluster, the queue's jobs and the log. The
// features' services take it from the Docket service; the rest of the service reaches them through its Ctx.
import type { JobState, JobView } from '@agentlab/core/jobs';
import { Context } from 'effect';
import type { DispatchData, NotifyData } from '../../docket/jobs/defs.ts';
import type { Base } from '../../utils/base.ts';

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

export interface DocketBase extends Base {
  jobs: Jobs;
}

export class Docket extends Context.Service<Docket, DocketBase>()('docket/Docket') {}
