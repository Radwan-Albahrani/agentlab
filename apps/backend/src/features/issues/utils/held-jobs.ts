// The service's jobs with the ones that change something held until `send` (after a commit; never after a rollback).
// A held call answers at once, so a change in a transaction never waits on the queue: nothing else runs inside it.
import { Context } from 'effect';
import type { Jobs } from '@/core/docket-queue.ts';

// The held jobs the work in this fiber queues through (undefined: the queue itself).
export const HeldJobs = Context.Reference<Jobs | undefined>('agentlab/issues/HeldJobs', {
  defaultValue: () => undefined,
});

export function heldJobs(jobs: Jobs): { jobs: Jobs; send: () => Promise<void> } {
  const held: (() => Promise<unknown>)[] = [];
  const later = (call: () => Promise<unknown>): Promise<void> => {
    held.push(call);
    return Promise.resolve();
  };
  return {
    jobs: {
      dispatch: (d) => later(() => jobs.dispatch(d)),
      notify: (d) => later(() => jobs.notify(d)),
      mergeOk: (runId, by, delayMs) => later(() => jobs.mergeOk(runId, by, delayMs)),
      undoMerge: async (runId) => {
        await later(() => jobs.undoMerge(runId));
        return true;
      },
      linearPush: (board, issue) => later(() => jobs.linearPush(board, issue)),
      linearSchedule: (board, on) => later(() => jobs.linearSchedule(board, on)),
      linearImport: (board, person) => jobs.linearImport(board, person),
      linearRepair: (board) => jobs.linearRepair(board),
      runStuck: (runId, atMs) => later(() => jobs.runStuck(runId, atMs)),
      ofIssue: (issue) => jobs.ofIssue(issue),
      list: (state) => jobs.list(state),
      find: (id) => jobs.find(id),
      retry: (id) => jobs.retry(id),
      dismiss: (id) => jobs.dismiss(id),
      failedFor: (agents) => jobs.failedFor(agents),
      cancelFor: (board, ids, by) => jobs.cancelFor(board, ids, by),
    },
    send: async () => {
      for (const call of held) await call();
    },
  };
}
