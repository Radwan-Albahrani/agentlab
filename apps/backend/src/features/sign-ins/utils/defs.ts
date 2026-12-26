// The sign-ins' job on the agent's queue. Its data is empty: the link, code and credential never enter a job.
import { defineJob } from '@agentlab/platform/queue';
import { z } from 'zod';
import { AGENT } from '@/core/queue.ts';

export const t3Link = defineJob({
  queue: AGENT,
  name: 't3-link',
  schema: z.object({}),
  title: () => 'Connect T3 once no chat is running',
  options: { attempts: 3, removeOnComplete: true, removeOnFail: true },
});
