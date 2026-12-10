// A wait as the hub lists it (a nudge): the wait's times with its job's state, tries and outcome.
import type { Job } from 'bullmq';
import type { z } from 'zod';
import type { Nudge } from '@agentlab/core/accounts';
import { asScalarString as str, isRecord } from '@agentlab/platform/utils/json';
import type { resume } from '@/features/waits/jobs.ts';
import type { Wait } from '@/features/waits/schema.ts';

export const LISTED = ['delayed', 'waiting', 'active', 'completed', 'failed'] as const;
export type Listed = (typeof LISTED)[number];
export const SETTLED = 'settled: '; // a dropped nudge's note, before why its chat is settled

type ResumeData = z.output<typeof resume.schema>;

const seconds = (ms: number | null): number | null => (ms === null ? null : ms / 1000);

// The wait's times, in the seconds the hub shows.
export function timesOf(w: Wait): Pick<Nudge, 'stopped' | 'resets_at' | 'due'> {
  return { stopped: w.stoppedMs / 1000, resets_at: seconds(w.resetsMs), due: w.dueMs / 1000 };
}

// bull: the list the job was read from (asking for its state afterwards could see a later one than its fields).
export function nudgeOf(job: Job, bull: Listed, data: ResumeData, wait: Wait): Nudge {
  const result: unknown = job.returnvalue;
  const outcome = isRecord(result) ? str(result['outcome']) : '';
  let state: Nudge['state'];
  let note = '';
  if (bull === 'completed') {
    state = outcome === 'dropped' ? 'dropped' : 'sent';
    note = isRecord(result) ? str(result['note']) : '';
  } else if (bull === 'failed') {
    state = 'gave_up';
    note = job.failedReason;
  } else if (job.attemptsMade > 0) {
    state = 'failed';
    note = job.failedReason;
  } else state = 'scheduled';
  return {
    run: data.run,
    thread: data.thread,
    title: data.title,
    ...timesOf(wait),
    state,
    at: (job.finishedOn ?? job.processedOn ?? job.timestamp) / 1000,
    tries: job.attemptsMade,
    note,
    by: data.by,
  };
}

// What a finished "Nudge now" says to the hub: '' when it was sent, else why there was nothing to send.
export function nudgedSaid(result: unknown): string {
  if (isRecord(result) && result['outcome'] === 'sent') return '';
  const note = isRecord(result) ? str(result['note']) : '';
  return note.startsWith(SETTLED)
    ? `the chat is settled (${note.slice(SETTLED.length)}); there's nothing to send`
    : "the chat went on before it; there's nothing to send";
}
