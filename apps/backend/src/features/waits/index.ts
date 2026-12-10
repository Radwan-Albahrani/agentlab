// The waits feature: chats a usage limit stopped, their waits (runs.db's waits) and the resume jobs that time them.
import { Layer } from 'effect';
import { WaitsController } from './controller.ts';
import { WaitsJobs } from './jobs.ts';
import { WaitsService } from './service.ts';

// What the waits need from the process: the database, the agent queue and T3.
export const WaitsLayer = Layer.mergeAll(WaitsService.layer, WaitsController.layer, WaitsJobs.layer);

export { waits, WAIT_STATES, type Wait, type WaitState } from './schema.ts';
export { NudgeRefused } from './errors.ts';
export { WaitsRepository } from './repository.ts';
export {
  CANCELLED,
  DROPPED,
  KEEP_MS,
  NUDGE,
  WaitsService,
  type Cancelled,
  type Outcome,
  type ResumeData,
} from './service.ts';
export { WaitsController } from './controller.ts';
export { MAX_TRIES, resume, WaitsJobs } from './jobs.ts';
export { dueMsOf, SCAN_MS } from './utils/delay.ts';
export { jobId } from './utils/ids.ts';
export { postpone } from './utils/postpone.ts';
export type { Stopped } from './utils/stopped.ts';
export { SETTLED } from './utils/nudge.ts';
