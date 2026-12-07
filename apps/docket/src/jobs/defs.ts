// The Docket service's jobs (queue 'docket'): calls to agents, the merge Undo window, notices to the hub, Linear.
import { defineJob } from '@agentlab/queue';
import { toAgent } from '@agentlab/contracts/docket-link';
import { toAgentSteer } from '@agentlab/contracts/docket-steer';
import { z } from 'zod';

export const QUEUE = 'docket';

// One call to an agent over its link; retried (with "<agent> is not reachable") until the link delivers it. When every
// try failed, what it meant shows on its issue (unreached.ts).
export const DispatchData = z.discriminatedUnion('call', [
  z.object({ call: z.literal('runMention'), agent: z.string(), issue: z.string(), input: toAgent.runMention.input }),
  z.object({ call: z.literal('startRun'), agent: z.string(), issue: z.string(), input: toAgent.startRun.input }),
  z.object({ call: z.literal('decide'), agent: z.string(), issue: z.string(), input: toAgent.decide.input }),
  z.object({ call: z.literal('stopRun'), agent: z.string(), issue: z.string(), input: toAgent.stopRun.input }),
  z.object({
    call: z.literal('steer'),
    agent: z.string(),
    issue: z.string(),
    comment: z.string(),
    input: toAgentSteer.steer.input,
  }),
]);
export type DispatchData = z.infer<typeof DispatchData>;

export const dispatch = defineJob({
  queue: QUEUE,
  name: 'dispatch',
  schema: DispatchData,
  title: (d) => {
    switch (d.call) {
      case 'runMention':
        return `Pass the @mention to ${d.agent}`;
      case 'startRun':
        return `Start ${d.agent}’s work`;
      case 'decide':
        return `Pass your answer on to ${d.agent}'s run`;
      case 'stopRun':
        return `Stop ${d.agent}'s run`;
      case 'steer':
        return `Pass your comment on to ${d.agent}'s run`;
    }
  },
  link: (d) =>
    d.call === 'runMention' || d.call === 'startRun'
      ? { label: d.input.issue.identifier, href: d.input.issue.url }
      : undefined,
});

// A merge's yes, 6 s later unless Undo removed it: then the decide goes to the agent.
export const MergeOkData = z.object({ runId: z.string(), by: z.string() });
export const mergeOk = defineJob({
  queue: QUEUE,
  name: 'merge-ok',
  schema: MergeOkData,
  title: () => 'Merge after the Undo window',
  options: { attempts: 1 }, // it only queues a dispatch, which retries on its own
});

export const NotifyData = z.object({
  person: z.string(),
  kind: z.enum(['mention', 'reply', 'assigned', 'ask', 'invite', 'status']),
  issue: z.string(), // the identifier; '' for an invitation
  board: z.string(), // the key
  notice: z.number().int(),
});
export type NotifyData = z.infer<typeof NotifyData>;
const NOTICE_WORDS: Record<NotifyData['kind'], string> = {
  mention: 'an @mention',
  reply: 'a reply',
  assigned: 'a card given to them',
  ask: 'a question for them',
  invite: 'an invitation',
  status: 'an issue they follow closed',
};
export const notify = defineJob({
  queue: QUEUE,
  name: 'notify',
  schema: NotifyData,
  title: (d) => `Tell ${d.person} about ${NOTICE_WORDS[d.kind]}${d.issue ? ` on ${d.issue}` : ''}`,
});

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

// A queued run turns stuck with time alone, so no row changes then: at that time, this job tells the changes feed when
// it did (Home counts it, its card says so).
export const RunStuckData = z.object({ runId: z.string() });
export const runStuck = defineJob({
  queue: QUEUE,
  name: 'run-stuck',
  schema: RunStuckData,
  title: () => 'Show a queued run that has not started',
  options: { attempts: 1, removeOnComplete: { count: 20 } },
});

export const DEFS = [
  dispatch,
  mergeOk,
  notify,
  linearSync,
  linearPush,
  linearImport,
  linearRepair,
  linearResync,
  runStuck,
];
