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
  title: (d) => `${d.call} on ${d.agent}`,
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
  kind: z.enum(['mention', 'reply', 'assigned', 'ask', 'invite']),
  issue: z.string(), // the identifier; '' for an invitation
  board: z.string(), // the key
  notice: z.number().int(),
});
export type NotifyData = z.infer<typeof NotifyData>;
export const notify = defineJob({
  queue: QUEUE,
  name: 'notify',
  schema: NotifyData,
  title: (d) => `Tell ${d.person} (${d.kind})`,
});

export const LinearSyncData = z.object({ board: z.string() });
export const linearSync = defineJob({
  queue: QUEUE,
  name: 'linear-sync',
  schema: LinearSyncData,
  title: () => 'Sync with Linear',
  options: { attempts: 1 }, // the next run of its scheduler is the retry
});

export const LinearPushData = z.object({ board: z.string(), issue: z.string() });
export const linearPush = defineJob({
  queue: QUEUE,
  name: 'linear-push',
  schema: LinearPushData,
  title: () => 'Send a change to Linear',
});

export const DEFS = [dispatch, mergeOk, notify, linearSync, linearPush];
