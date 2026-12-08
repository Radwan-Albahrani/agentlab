// The host's schedules: the queues' job schedulers kept in line with the cluster (backups, updates, the cleanup and
// the dependency upgrade), listed for the hub, run now on request.
import type { JobRef } from '../../../host/utils/context.ts';
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '../../../host/utils/context.ts';
import { failing, type CheckFailed } from '../../../host/utils/errors.ts';
import type { Queues } from './utils/enqueue.ts';
import { listSchedules, previewCleanup, runNow, syncSchedules, type ScheduleName } from './utils/schedules.ts';

export class JobsService extends Context.Service<
  JobsService,
  {
    readonly sync: Effect.Effect<void, CheckFailed>;
    readonly schedules: Effect.Effect<{ name: ScheduleName; pattern: string; next: number | null }[], CheckFailed>;
    readonly runNow: (name: ScheduleName) => Effect.Effect<JobRef, CheckFailed>;
    readonly previewCleanup: Effect.Effect<JobRef, CheckFailed>;
  }
>()('agentlab/host/jobs/JobsService') {
  static layer(queues: Queues): Layer.Layer<JobsService, never, HostContext> {
    return Layer.effect(
      JobsService,
      Effect.gen(function* make() {
        const host = yield* HostContext;
        return JobsService.of({
          sync: Effect.tryPromise({
            try: () => syncSchedules(queues, host.cluster()),
            catch: failing('schedules'),
          }).pipe(wide('host.jobs.sync')),
          schedules: Effect.tryPromise({
            try: () => listSchedules(queues, host.cluster()),
            catch: failing('schedules'),
          }),
          runNow: (name) =>
            Effect.tryPromise({ try: () => runNow(queues, host.cluster(), name), catch: failing('run now') }).pipe(
              wide('host.jobs.run-now', { job: { schedule: name } }),
            ),
          previewCleanup: Effect.tryPromise({
            try: () => previewCleanup(queues),
            catch: failing('cleanup preview'),
          }).pipe(wide('host.jobs.preview-cleanup')),
        });
      }),
    );
  }
}
