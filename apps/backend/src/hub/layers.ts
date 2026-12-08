// The features' services over hub.db, built once from what main opened. The rest of the hub reaches them through the
// shapes this gives.
import { Effect, Layer } from 'effect';
import { DisplayRepository, DisplayService, type DisplayApi } from '../features/display/index.ts';
import { InboxRepository, InboxService, type InboxApi } from '../features/inbox/index.ts';
import {
  PushRepository,
  PushService,
  SentRepository,
  SentService,
  type PushApi,
  type SentApi,
} from '../features/push/index.ts';
import { HubBase, type Base } from '../utils/base.ts';

export interface Features {
  display: DisplayApi;
  inbox: InboxApi;
  push: PushApi;
  sent: SentApi;
}

// The one place the layers are provided.
export function featuresOf(base: Base): Features {
  const services = Effect.gen(function* services() {
    return {
      display: yield* DisplayService,
      inbox: yield* InboxService,
      push: yield* PushService,
      sent: yield* SentService,
    };
  });
  const root = Layer.succeed(HubBase, base);
  const repositories = Layer.mergeAll(
    DisplayRepository.layer,
    InboxRepository.layer,
    PushRepository.layer,
    SentRepository.layer,
  ).pipe(Layer.provide(root));
  const layer = Layer.mergeAll(DisplayService.layer, InboxService.layer, PushService.layer, SentService.layer).pipe(
    Layer.provide(Layer.merge(repositories, root)),
  );
  return Effect.runSync(services.pipe(Effect.provide(layer)));
}
