// What the channels tests share: an in-memory channels.db made the way the service makes it, and the repositories an
// actor works with, built over it.
import { Effect, Layer } from 'effect';
import type { Channel } from '@agentlab/core/channels';
import {
  ChannelsRepository,
  ConversationsService,
  PoliciesRepository,
  StoreRepository,
  type ActorDeps,
  type Runtime,
} from '#backend/src/features/channels/channels/index.ts';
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

// The rows a channel's threads, policies and settings hang on (what the service writes when it applies the channel).
export function seedChannel(deps: Pick<ActorDeps, 'channels'>, channel: Channel): void {
  deps.channels.sync([channel], Date.now());
}
