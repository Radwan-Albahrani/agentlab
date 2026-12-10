// The jobs feature: every background job, one system. The host's side keeps the host queue's kinds of job and their
// workers, the schedules, and the sensing loops whose every fix is a job (utils/loop.ts); the hub's side is the Jobs
// center across every stack's queues with its controls, and the hub's own queue (pushes and asks to companions); the
// companion's side is the `jobs` commands in chat (utils/commands.ts).
export { JobsApplier } from './applier.service.ts';
export { JOBS_ROUTES } from './controller.ts';
export { JobsService } from './service.ts';
export * as commands from './utils/commands.ts';
export { CHORES, CONCURRENCY, DEFS, HOST, manageJob, NETWORK, QUEUES, REQUESTS } from './utils/defs.ts';
export { enqueueOf, type Queues as HostQueues } from './utils/enqueue.ts';
export { watch } from './utils/loop.ts';
export {
  askJob,
  HOLD_MS,
  holdId,
  Queues,
  whoseData,
  workers,
  type Background,
  type Senders,
  type Whose,
} from './utils/queues.ts';
export { FAILED, handlers, RESULT, STEP } from './utils/worker.ts';
