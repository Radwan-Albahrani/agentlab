// A task's life in the companion, one module per part, read as one: `tasking`.
import './turns.ts'; // the turn job's worker registers itself as it loads

export { turnId, turnJob, waitingId, waitingJob } from './turn-data.ts';
export * from './finish.ts';
export * from './follow-up.ts';
export * from './history.ts';
export { typedInT3 } from './in-t3.ts';
export * from './lines.ts';
export * from './progress.ts';
export * from './start.ts';
export * from './thinking-clock.ts';
export * from './tick.ts';
export * from './waiting.ts';
export * from './waits.ts';
