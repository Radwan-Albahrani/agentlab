// The features already shaped as Effect services, built once from what the app opened: runs.db, the agent queue and
// T3. The rest of the app reaches them through the shapes this gives.
import type { Queue } from 'bullmq';
import { Effect, Layer, type Context } from 'effect';
import { T3, type T3Client } from '@agentlab/t3';
import { ChatsService } from './features/chats/index.ts';
import { WaitsController, WaitsService } from './features/waits/index.ts';
import { RunsDatabase, type RunsDb } from './utils/db.ts';
import { AgentQueue } from './utils/queues.ts';

export type ChatsShape = Context.Service.Shape<typeof ChatsService>;
export type WaitsShape = Context.Service.Shape<typeof WaitsService>;

export interface Features {
  chats: ChatsShape;
  waits: WaitsShape;
  waitsController: Context.Service.Shape<typeof WaitsController>;
}

export function featuresLayer(db: RunsDb, agentQueue: Queue, t3: T3Client) {
  return Layer.mergeAll(ChatsService.layer, WaitsService.layer, WaitsController.layer).pipe(
    Layer.provide(
      Layer.mergeAll(Layer.succeed(RunsDatabase, db), Layer.succeed(AgentQueue, agentQueue), Layer.succeed(T3, t3)),
    ),
  );
}

export function featuresOf(db: RunsDb, agentQueue: Queue, t3: T3Client): Features {
  const services = Effect.gen(function* services() {
    return { chats: yield* ChatsService, waits: yield* WaitsService, waitsController: yield* WaitsController };
  });
  return Effect.runSync(services.pipe(Effect.provide(featuresLayer(db, agentQueue, t3))));
}
