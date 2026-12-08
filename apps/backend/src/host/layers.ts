// The host's services, provided once per program over its Host: every feature's layer, merged. main.ts makes the
// runtime from these and the controller and the loops run their effects on it. The watcher adds the schedules, which
// need its queues.
import { Layer, ManagedRuntime } from 'effect';
import { AlertsService } from '../features/alerts/host/index.ts';
import { CleanupService } from '../features/cleanup/host/index.ts';
import { CompanionsService } from '../features/companions/host/index.ts';
import { DepsService } from '../features/deps/index.ts';
import { EventsRepository, EventsService } from '../features/events/index.ts';
import { JobsService, type Queues } from '../features/jobs/host/index.ts';
import { SecretsService } from '../features/secrets/host/index.ts';
import { StacksService } from '../features/stacks/index.ts';
import { StorageService } from '../features/storage/index.ts';
import { ThrottleService } from '../features/throttle/host/index.ts';
import { HostContext, type Host } from '../entry/host/context.ts';

export type HostServices =
  | AlertsService
  | CleanupService
  | CompanionsService
  | DepsService
  | EventsService
  | SecretsService
  | StacksService
  | StorageService
  | ThrottleService;

export type WatchServices = HostServices | JobsService;

function hostLayer(host: Host): Layer.Layer<HostServices> {
  return Layer.mergeAll(
    AlertsService.layer,
    CleanupService.layer,
    CompanionsService.layer,
    DepsService.layer,
    SecretsService.layer,
    StacksService.layer,
    StorageService.layer,
    ThrottleService.layer,
    EventsService.layer.pipe(Layer.provide(EventsRepository.layer(host.paths.watch))),
  ).pipe(Layer.provide(Layer.succeed(HostContext, host)));
}

export function hostRuntime(host: Host): ManagedRuntime.ManagedRuntime<HostServices, never> {
  return ManagedRuntime.make(hostLayer(host));
}

export function watchRuntime(host: Host, queues: Queues): ManagedRuntime.ManagedRuntime<WatchServices, never> {
  const jobs = JobsService.layer(queues).pipe(Layer.provide(Layer.succeed(HostContext, host)));
  return ManagedRuntime.make(Layer.mergeAll(hostLayer(host), jobs));
}
