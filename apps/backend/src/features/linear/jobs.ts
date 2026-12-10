// Linear sync's jobs (queue 'docket'): the pull, a push, the import of a team and the re-sync of a board's issues. The
// definitions are what the Docket entry registers with its queue; `LinearJobs` is what each one does when it runs.
import { defineJob } from '@agentlab/platform/queue';
import { Context, Effect, Layer } from 'effect';
import { z } from 'zod';
import { DOCKET } from '@/core/queue.ts';
import { Docket } from '@/entry/docket/base.ts';
import { LinearService } from './service.ts';
import type { LinearFailure } from './utils/failures.ts';
import type { Progress } from './utils/types.ts';

export const LinearSyncData = z.object({ board: z.string() });
export const linearSync = defineJob({
  queue: DOCKET,
  name: 'linear-sync',
  schema: LinearSyncData,
  title: () => 'Sync a board with Linear',
  // the next run of its scheduler is the retry; a run that went fine is the schedule's last run, not a job to keep
  options: { attempts: 1, removeOnComplete: { count: 20 } },
});

export const LinearPushData = z.object({ board: z.string(), issue: z.string() });
export const linearPush = defineJob({
  queue: DOCKET,
  name: 'linear-push',
  schema: LinearPushData,
  title: () => 'Send a change to Linear',
});

// A board's first pull from Linear, the whole team, for the person who imported it (its progress: { done, total }).
export const LinearImportData = z.object({ board: z.string(), person: z.string() });
export const linearImport = defineJob({
  queue: DOCKET,
  name: 'linear-import',
  schema: LinearImportData,
  title: () => 'Import a board from Linear',
  options: { attempts: 3, backoff: { type: 'exponential', delay: 10_000 } }, // a person waits on it
});

// Every issue of a board linked to Linear read again and corrected (its progress: { done, total }).
export const LinearRepairData = z.object({ board: z.string() });
export const linearRepair = defineJob({
  queue: DOCKET,
  name: 'linear-repair',
  schema: LinearRepairData,
  title: () => 'Re-sync a board’s issues with Linear',
  options: { attempts: 3, backoff: { type: 'exponential', delay: 30_000 } },
});

// Every 6 hours (a scheduler per board synced with Linear) the board's re-sync is queued as the owner's Re-sync queues
// it: one linear-repair job, none while one already waits or runs.
export const RESYNC_PATTERN = '0 */6 * * *';
export const LinearResyncData = z.object({ board: z.string() });
export const linearResync = defineJob({
  queue: DOCKET,
  name: 'linear-resync',
  schema: LinearResyncData,
  title: () => 'Queue a board’s 6-hourly re-sync with Linear',
  options: { attempts: 1, removeOnComplete: { count: 20 } },
});

export interface LinearJobsApi {
  readonly sync: (board: string) => Effect.Effect<void, LinearFailure>;
  readonly push: (board: string, issue: string) => Effect.Effect<void, LinearFailure>;
  // `last`: no try is left after this one
  readonly import: (board: string, last: boolean, progress: Progress) => Effect.Effect<void, LinearFailure>;
  readonly repair: (board: string, progress: Progress) => Effect.Effect<void, LinearFailure>;
  readonly resync: (board: string) => Effect.Effect<void>;
}

export class LinearJobs extends Context.Service<LinearJobs, LinearJobsApi>()('agentlab/linear/LinearJobs') {
  static readonly make = Effect.gen(function* make() {
    const { jobs } = yield* Docket;
    const linear = yield* LinearService;
    return {
      sync: (board) => Effect.asVoid(linear.pull(board)),
      push: linear.push,
      import: (board, last, progress) => Effect.asVoid(linear.runImport(board, last, progress)),
      repair: (board, progress) => Effect.asVoid(linear.repair(board, progress)),
      resync: (board) =>
        Effect.gen(function* resync() {
          // its sync may have been turned off meanwhile
          if ((yield* linear.syncedBoards()).includes(board)) yield* Effect.promise(() => jobs.linearRepair(board));
        }),
    } satisfies LinearJobs['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(LinearService.layer));
}
