// The Docket service's jobs (queue 'docket'): calls to agents, the merge Undo window, notices to the hub; each feature's
// own jobs (Linear sync) are in its folder.
import { defineJob } from '@agentlab/platform/queue';
import { toAgent } from '@agentlab/core/docket-link';
import { toAgentSteer } from '@agentlab/core/docket-steer';
import { z } from 'zod';
import { linearImport, linearPush, linearRepair, linearResync, linearSync } from '../../features/linear-sync/index.ts';
import { QUEUE } from './queue-name.ts';

export { QUEUE };

// The run request a call carries out (jobs of before requests have none).
const Request = z.string().optional();

// One call to an agent over its link; retried (with "<agent> is not reachable") until the link delivers it. When every
// try failed, what it meant shows on its run (the features/runs unreached rules).
export const DispatchData = z.discriminatedUnion('call', [
  z.object({ call: z.literal('runMention'), agent: z.string(), issue: z.string(), input: toAgent.runMention.input }),
  z.object({
    call: z.literal('startRun'),
    request: Request,
    agent: z.string(),
    issue: z.string(),
    input: toAgent.startRun.input,
  }),
  z.object({
    call: z.literal('decide'),
    request: Request,
    agent: z.string(),
    issue: z.string(),
    input: toAgent.decide.input,
  }),
  z.object({
    call: z.literal('stopRun'),
    request: Request,
    agent: z.string(),
    issue: z.string(),
    input: toAgent.stopRun.input,
  }),
  z.object({
    call: z.literal('steer'),
    request: Request,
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
