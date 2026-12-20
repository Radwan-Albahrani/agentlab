// The keeper's job on the agent's queue: one scheduler per signed-in OAuth connector under its own key, every few minutes
// (utils/signin.ts says how many).
import type { Queue } from 'bullmq';
import { z } from 'zod';
import { defineJob } from '@agentlab/platform/queue';
import { AGENT } from '@/core/queue.ts';
import type { SigninJobs } from './signin.ts';

export const signinCheck = defineJob({
  queue: AGENT,
  name: 'connector-signin',
  schema: z.object({ server: z.string().min(1) }),
  title: (d) => `Keep the ${d.server} sign-in fresh`,
  // a failed check is the next one's to find: the job never retries on its own
  options: { attempts: 1, removeOnComplete: true, removeOnFail: { age: 86400 } },
});

const PREFIX = 'connector-signin-';
const keyOf = (server: string) => `${PREFIX}${server}`;

export function bullSigninJobs(queue: Queue): SigninJobs {
  return {
    every: async (server, everyMs) => {
      const found = await queue.getJobScheduler(keyOf(server));
      if (found?.every === everyMs) return;
      await queue.upsertJobScheduler(
        keyOf(server),
        { every: everyMs },
        { name: signinCheck.name, data: signinCheck.schema.parse({ server }), opts: signinCheck.options },
      );
    },
    unschedule: async (server) => {
      await queue.removeJobScheduler(keyOf(server));
    },
    scheduled: async () =>
      (await queue.getJobSchedulers())
        .filter((s) => s.name === signinCheck.name && s.key.startsWith(PREFIX))
        .map((s) => s.key.slice(PREFIX.length)),
  };
}
