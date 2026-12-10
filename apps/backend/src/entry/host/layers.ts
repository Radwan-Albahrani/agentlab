// The host's services, provided once per program over its Host: every feature's layer, merged. main.ts makes the
// runtime from these and the controller and the loops run their effects on it. The watcher adds the schedules, which
// need its queues.
import { Layer, ManagedRuntime } from 'effect';
import { AlertsApplier } from '@/features/alerts/index.ts';
import { CleanupService } from '@/features/cleanup/index.ts';
import { CompanionsRequestsService } from '@/features/companions/index.ts';
import { DepsService } from '@/features/deps/index.ts';
import { DeploysApplier } from '@/features/deploys/index.ts';
import { EventsRepository, EventsService } from '@/features/events/index.ts';
import { JobsApplier, type HostQueues } from '@/features/jobs/index.ts';
import { SecretsApplierService } from '@/features/secrets/index.ts';
import { StacksApplier } from '@/features/stacks/index.ts';
import { StorageApplier } from '@/features/storage/index.ts';
import { ThrottleService } from '@/features/throttle/index.ts';
import { HostContext, type Host } from '@/entry/host/context.ts';

export type HostServices =
  | AlertsApplier
  | CleanupService
  | DeploysApplier
  | CompanionsRequestsService
  | DepsService
  | EventsService
  | SecretsApplierService
  | StacksApplier
  | StorageApplier
  | ThrottleService;

export type WatchServices = HostServices | JobsApplier;

function hostLayer(host: Host): Layer.Layer<HostServices> {
  return Layer.mergeAll(
    AlertsApplier.layer,
    CleanupService.layer,
    DeploysApplier.layer,
    CompanionsRequestsService.layer,
    DepsService.layer,
    SecretsApplierService.layer,
    StacksApplier.layer,
    StorageApplier.layer,
    ThrottleService.layer,
    EventsService.layer.pipe(Layer.provide(EventsRepository.layer(host.paths.watch))),
  ).pipe(Layer.provide(Layer.succeed(HostContext, host)));
}

export function hostRuntime(host: Host): ManagedRuntime.ManagedRuntime<HostServices, never> {
  return ManagedRuntime.make(hostLayer(host));
}

export function watchRuntime(host: Host, queues: HostQueues): ManagedRuntime.ManagedRuntime<WatchServices, never> {
  const jobs = JobsApplier.layer(queues).pipe(Layer.provide(Layer.succeed(HostContext, host)));
  return ManagedRuntime.make(Layer.mergeAll(hostLayer(host), jobs));
}
