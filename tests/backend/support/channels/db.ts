// What the channels tests share: an in-memory channels.db made the way the service makes it, and the repositories an
// actor works with, built over it.
import { Effect, Layer, type Context } from 'effect';
import type { Channel } from '@agentlab/core/channels';
import {
  ChannelsController,
  ChannelsRepository,
  ChannelsRuntime,
  ChannelsService,
  ConversationsService,
  PoliciesRepository,
  StoreRepository,
  type ActorDeps,
  type Runtime,
} from '#backend/src/features/channels/index.ts';
import { openChannels } from '#backend/src/entry/channels/db.ts';
import { Database, type Db } from '#backend/src/utils/database.ts';

export interface Memory {
  db: Db;
  close: () => void;
}

// channels.db in memory, at the current schema.
export function openMemory(): Memory {
  const { db, close } = openChannels('');
  return { db, close };
}

type Repos = Pick<ActorDeps, 'channels' | 'conversations' | 'policies' | 'store'>;

export function reposOf(db: Db): Repos {
  const layer = Layer.mergeAll(
    ChannelsRepository.layer,
    ConversationsService.layer,
    PoliciesRepository.layer,
    StoreRepository.layer,
  ).pipe(Layer.provide(Database.layer(db)));
  return Effect.runSync(
    Effect.gen(function* repos() {
      return {
        channels: yield* ChannelsRepository,
        conversations: yield* ConversationsService,
        policies: yield* PoliciesRepository,
        store: yield* StoreRepository,
      } satisfies Repos;
    }).pipe(Effect.provide(layer)),
  );
}

export function depsOf(db: Db, runtime: Runtime): ActorDeps {
  return { ...runtime, ...reposOf(db) };
}

export interface Features {
  service: Context.Service.Shape<typeof ChannelsService>;
  controller: Context.Service.Shape<typeof ChannelsController>;
}

// The service and its controller over channels.db and the runtime, as main builds them.
export function featuresOf(db: Db, runtime: Runtime): Features {
  const services = Effect.gen(function* services() {
    return { service: yield* ChannelsService, controller: yield* ChannelsController };
  });
  const layer = Layer.mergeAll(ChannelsService.layer, ChannelsController.layer).pipe(
    Layer.provide(Layer.mergeAll(Database.layer(db), Layer.succeed(ChannelsRuntime, runtime))),
  );
  return Effect.runSync(services.pipe(Effect.provide(layer)));
}

// The rows a channel's threads, policies and settings hang on (what the service writes when it applies the channel).
export function seedChannel(deps: Pick<ActorDeps, 'channels'>, channel: Channel): void {
  deps.channels.sync([channel], Date.now());
}
