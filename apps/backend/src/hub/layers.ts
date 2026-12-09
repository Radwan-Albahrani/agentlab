// The features' services over hub.db, built once from what main opened. The rest of the hub reaches them through the
// shapes this gives.
import { Effect, Layer } from 'effect';
import { DisplayRepository, DisplayService, type DisplayApi } from '../features/display/index.ts';
import { InboxRepository, InboxService, type InboxApi } from '../features/inbox/index.ts';
import { RowOwnersRepository } from '../features/people/index.ts';
import {
  PushRepository,
  PushService,
  SentRepository,
  SentService,
  type PushApi,
  type SentApi,
} from '../features/push/index.ts';
import { Secrets, type SecretStore, type SecretsOptions } from '../features/secrets/index.ts';
import { HubBase, type Base } from '../utils/base.ts';

export interface Features {
  display: DisplayApi;
  inbox: InboxApi;
  push: PushApi;
  sent: SentApi;
  secrets: SecretStore;
}

// The one place the layers are provided.
export function featuresOf(base: Base, secrets: SecretsOptions): Features {
  const services = Effect.gen(function* services() {
    return {
      display: yield* DisplayService,
      inbox: yield* InboxService,
      push: yield* PushService,
      sent: yield* SentService,
      secrets: yield* Secrets,
    };
  });
  const root = Layer.succeed(HubBase, base);
  const owners = RowOwnersRepository.layer.pipe(Layer.provide(root));
  const repositories = Layer.mergeAll(
    DisplayRepository.layer,
    InboxRepository.layer,
    PushRepository.layer,
    SentRepository.layer,
  ).pipe(Layer.provide(Layer.merge(owners, root)));
  const layer = Layer.mergeAll(
    DisplayService.layer,
    InboxService.layer,
    PushService.layer,
    SentService.layer,
    Secrets.layer(secrets),
  ).pipe(Layer.provide(Layer.mergeAll(repositories, root)));
  return Effect.runSync(services.pipe(Effect.provide(layer)));
}
