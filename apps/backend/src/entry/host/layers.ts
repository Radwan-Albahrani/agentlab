// The host's services, provided once per program over its Host: every feature's layer, merged. main.ts makes the
// runtime from these and the controller and the loops run their effects on it. The watcher adds the schedules, which
// need its queues.
import { Layer, ManagedRuntime } from 'effect';
import { AlertsLayer, type AlertsApplierService } from '@/features/alerts/index.ts';
import { CleanupLayer, type CleanupService } from '@/features/cleanup/index.ts';
import { CompanionsRequestsService } from '@/features/companions/index.ts';
import { DepsLayer, type DepsService } from '@/features/deps/index.ts';
import { DeploysApplierService } from '@/features/deploys/index.ts';
import { EventsLayer, type EventsService } from '@/features/events/index.ts';
import type { QueueRequest } from '@/features/companions/index.ts';
import { JobsApplierService, JobsLoopService, type HostQueues } from '@/features/jobs/index.ts';
import { SecretsApplierService } from '@/features/secrets/index.ts';
import { StacksApplierService } from '@/features/stacks/index.ts';
import { StorageApplierService } from '@/features/storage/index.ts';
import { ThrottleService } from '@/features/throttle/index.ts';
import { HostContext, type Host } from '@/entry/host/context.ts';

export type HostServices =
  | AlertsApplierService
  | CleanupService
  | DeploysApplierService
  | CompanionsRequestsService
  | DepsService
  | EventsService
  | SecretsApplierService
  | StacksApplierService
  | StorageApplierService
  | ThrottleService;

export type WatchServices = HostServices | JobsApplierService | JobsLoopService;

function hostLayer(host: Host): Layer.Layer<HostServices> {
  return Layer.mergeAll(
    AlertsLayer,
    CleanupLayer,
    DeploysApplierService.layer,
    CompanionsRequestsService.layer,
    DepsLayer,
    SecretsApplierService.layer,
    StacksApplierService.layer,
    StorageApplierService.layer,
    ThrottleService.layer,
    EventsLayer(host.paths.watch),
  ).pipe(Layer.provide(Layer.succeed(HostContext, host)));
}

export function hostRuntime(host: Host): ManagedRuntime.ManagedRuntime<HostServices, never> {
  return ManagedRuntime.make(hostLayer(host));
}

// The watcher's: the host's services, the schedules and the sensing loops, over the host queue.
export function watchRuntime(
  host: Host,
  queues: HostQueues,
  queueRequest: QueueRequest,
): ManagedRuntime.ManagedRuntime<WatchServices, never> {
  const context = Layer.succeed(HostContext, host);
  const base = Layer.mergeAll(hostLayer(host), JobsApplierService.layer(queues).pipe(Layer.provide(context)));
  const loop = JobsLoopService.layer(queues, queueRequest).pipe(Layer.provide(context), Layer.provideMerge(base));
  return ManagedRuntime.make(loop);
}
