// The job that adds one repository, on a queue of its own: a big clone never holds the agent's chores back.
import { defineJob } from '@agentlab/platform/queue';
import { z } from 'zod';

export const REPOS = 'repos';

export const addRepo = defineJob({
  queue: REPOS,
  name: 'add-repo',
  schema: z.object({ repo: z.string().min(3) }),
  title: (d) => `Add ${d.repo}`,
  // its id (the repository) dedupes only while it waits or runs, so Retry adds it again
  options: { attempts: 3, removeOnComplete: true, removeOnFail: true },
});
