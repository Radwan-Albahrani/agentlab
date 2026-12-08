// Linear sync's jobs (queue 'docket'): the pull, a push, the import of a team and the re-sync of a board's issues.
import { defineJob } from '@agentlab/platform/queue';
import { z } from 'zod';
import { QUEUE } from '../../docket/jobs/queue-name.ts';

export const LinearSyncData = z.object({ board: z.string() });
export const linearSync = defineJob({
  queue: QUEUE,
  name: 'linear-sync',
  schema: LinearSyncData,
  title: () => 'Sync a board with Linear',
  // the next run of its scheduler is the retry; a run that went fine is the schedule's last run, not a job to keep
  options: { attempts: 1, removeOnComplete: { count: 20 } },
});

export const LinearPushData = z.object({ board: z.string(), issue: z.string() });
export const linearPush = defineJob({
  queue: QUEUE,
  name: 'linear-push',
  schema: LinearPushData,
  title: () => 'Send a change to Linear',
});

// A board's first pull from Linear, the whole team, for the person who imported it (its progress: { done, total }).
export const LinearImportData = z.object({ board: z.string(), person: z.string() });
export const linearImport = defineJob({
  queue: QUEUE,
  name: 'linear-import',
  schema: LinearImportData,
  title: () => 'Import a board from Linear',
  options: { attempts: 3, backoff: { type: 'exponential', delay: 10_000 } }, // a person waits on it
});

// Every issue of a board linked to Linear read again and corrected (its progress: { done, total }).
export const LinearRepairData = z.object({ board: z.string() });
export const linearRepair = defineJob({
  queue: QUEUE,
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
  queue: QUEUE,
  name: 'linear-resync',
  schema: LinearResyncData,
  title: () => 'Queue a board’s 6-hourly re-sync with Linear',
  options: { attempts: 1, removeOnComplete: { count: 20 } },
});
