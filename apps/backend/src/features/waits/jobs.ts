// The waits feature's job: the timer of a wait (runs.db's waits keeps the wait itself).
import { z } from 'zod';
import { defineJob } from '@agentlab/platform/queue';
import { AGENT } from '../../utils/queue.ts';
import { SCAN_MS } from './utils/delay.ts';

export const MAX_TRIES = 5; // a "continue" T3 refused is tried again each minute, then given up

// Say "continue" to a chat a usage limit stopped, once the limit has reset (a delayed job; its id names the stopped run,
// so each stopped run gets one). by: the schedule, or someone on the hub who asked for it now.
export const resume = defineJob({
  queue: AGENT,
  name: 'resume',
  schema: z.object({
    run: z.string(),
    thread: z.string(),
    title: z.string(),
    by: z.enum(['schedule', 'hub']),
  }),
  title: (d) => (d.title ? `Continue “${d.title}” after its usage limit` : 'Continue a chat after its usage limit'),
  link: (d) => ({ label: 'T3 chat', thread: d.thread }),
  options: { attempts: MAX_TRIES, backoff: { type: 'fixed', delay: SCAN_MS }, removeOnComplete: { age: 3 * 86400 } },
});

export const jobId = (run: string): string => `resume-${run.replaceAll(':', '_')}`;
