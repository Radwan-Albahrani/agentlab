// A run as the rest of the Docket service reads it (its pull request, ask, halt and wait as objects, or null), and the
// plain rules every feature shares about one: whether it runs, what it can be taken back to, whether a status is closed.
import {
  isClosedType,
  RESUMABLE_OF,
  RUNNING,
  type Ask,
  type Criterion,
  type Halt,
  type Resumable,
  type ResumeTo,
  type RunWait,
  type Stage,
  type StopCause,
} from '@agentlab/core/docket-model';

export interface RunPr {
  repo: string;
  number: number;
  url: string;
}

export interface RunAsk {
  kind: Ask;
  text: string;
  at: number;
}

// a stopped or failed run's chats as its agent last reported them (at: that report's time, epoch ms)
export interface RunHalt {
  state: Halt;
  why: string;
  at: number;
}

export interface RunRow {
  id: string;
  issue: string;
  agent: string;
  companion: string;
  attempt: number;
  stage: Stage;
  detail: string;
  picked: string;
  pr: RunPr | null;
  noPr: boolean; // its plan ends without a pull request
  result: string; // what a run done without one did or found ('' : none)
  doneWhen: Criterion[]; // what says its issue is done, with the proofs so far
  ask: RunAsk | null;
  halt: RunHalt | null;
  wait: RunWait | null;
  resumeTo: ResumeTo;
  stopCause: StopCause;
  stopBy: string;
  seq: number;
  mergeAt: number;
  dismissed: boolean;
  started: number;
  updated: number;
}

export function isRunning(run: RunRow | undefined): run is RunRow {
  return run !== undefined && RUNNING.includes(run.stage);
}

// What the issue's run can be taken back to: it failed or stopped, its agent keeps a chat holding the plan, and its
// owner has not dismissed it ('' : nothing, or not now).
export function resumeOf(run: RunRow | undefined): Resumable {
  if (!run || run.dismissed || (run.stage !== 'failed' && run.stage !== 'stopped')) return '';
  return RESUMABLE_OF[run.resumeTo];
}

// The merged run's pull request its agent can watch to production: not a watch's own fix (`followed`: its watch is on
// it already), in a repository the agent has.
export function watchablePr(
  run: Pick<RunRow, 'stage' | 'pr' | 'agent'> | undefined,
  followed: boolean,
  repos: readonly { agent: string; github: string }[],
): RunPr | null {
  if (run?.stage !== 'merged' || !run.pr || followed) return null;
  const repo = run.pr.repo.toLowerCase();
  return repos.some((r) => r.agent === run.agent && r.github.toLowerCase() === repo) ? run.pr : null;
}

// The id of the comment a finished run leaves on its issue: one per attempt, so a report sent again adds nothing.
export const saidCommentId = (runId: string, attempt: number): string =>
  `done-${Bun.hash(`${runId}/${attempt}`).toString(36)}`;

// Done, canceled or a duplicate: agents never start it.
export function closedIn(
  statusOf: (board: string, status: string) => { type: string } | undefined,
  issue: { board: string; status: string },
): boolean {
  return isClosedType(statusOf(issue.board, issue.status)?.type);
}
