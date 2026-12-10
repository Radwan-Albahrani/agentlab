// The keepalive feature: an opt-in ping per signed-in provider so its rolling usage window is always running. The
// switch is the agent's `usage_keepalive` setting; each provider's ping is a job on the agent's queue.
import type { Queue } from 'bullmq';
import { Layer } from 'effect';
import { KeepaliveController } from './controller.ts';
import { KeepaliveJobs } from './jobs.ts';
import { KeepaliveService } from './service.ts';
import type { Deps } from './utils/keepalive.ts';

// What the agent gives it: `deps` (T3's providers, the sign-ins, the pool's usage data, the model call, the switch's
// file) and its own queue.
export const KeepaliveLayer = (deps: Deps, queue: Queue) =>
  Layer.mergeAll(
    KeepaliveService.layer(deps, queue),
    KeepaliveJobs.layer(deps),
    KeepaliveController.layer.pipe(Layer.provide(KeepaliveService.layer(deps, queue))),
  );

export { KeepaliveController, KeepaliveJobs, KeepaliveService };
export { PingData, usagePing } from './utils/ping-job.ts';
export { isOn, jobId, reconcile, SETTING, step, turn, view, type Deps, type Provider } from './utils/keepalive.ts';
export {
  AFTER_RESET_S,
  backoffS,
  BACKOFF_MAX_S,
  BACKOFF_S,
  nextPing,
  PING_PROMPT,
  rollingOf,
  ROLLING,
  SIGNED_OUT_LOOK_S,
} from './utils/plan.ts';
