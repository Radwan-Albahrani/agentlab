// The features already shaped as Effect services, built once from what the app opened: runs.db, the agent queue, T3 and
// the models feature's files. The rest of the app reaches them through the shapes this gives.
import type { Queue } from 'bullmq';
import { Effect, Layer, type Context } from 'effect';
import { T3, type T3Client } from '@agentlab/t3';
import { ChatsService } from './features/chats/index.ts';
import { ModelsController, ModelsFiles, ModelsNotes, ModelsService } from './features/models/index.ts';
import { WaitsController, WaitsService } from './features/waits/index.ts';
import { RunsDatabase, type RunsDb } from './utils/db.ts';
import { AgentQueue } from './utils/queues.ts';

export type ChatsShape = Context.Service.Shape<typeof ChatsService>;
export type WaitsShape = Context.Service.Shape<typeof WaitsService>;
export type ModelsShape = Context.Service.Shape<typeof ModelsService>;

export interface Features {
  chats: ChatsShape;
  waits: WaitsShape;
  waitsController: Context.Service.Shape<typeof WaitsController>;
  models: ModelsShape;
  modelsController: Context.Service.Shape<typeof ModelsController>;
}

// What the models feature reads and writes, and how the agent's notes are rewritten; none: it touches no file.
export interface ModelsEnv {
  models: string;
  agent: string;
  notes: string;
  refreshNotes: () => Promise<void>;
}

const NO_MODELS: ModelsEnv = { models: '', agent: '', notes: '', refreshNotes: () => Promise.resolve() };

export function featuresLayer(db: RunsDb, agentQueue: Queue, t3: T3Client, models: ModelsEnv = NO_MODELS) {
  const modelsLayer = Layer.mergeAll(
    ModelsService.layer,
    ModelsController.layer.pipe(Layer.provide(ModelsService.layer)),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ModelsFiles, { models: models.models, agent: models.agent, notes: models.notes }),
        Layer.succeed(ModelsNotes, { refresh: Effect.promise(models.refreshNotes) }),
      ),
    ),
  );
  return Layer.mergeAll(ChatsService.layer, WaitsService.layer, WaitsController.layer, modelsLayer).pipe(
    Layer.provide(
      Layer.mergeAll(Layer.succeed(RunsDatabase, db), Layer.succeed(AgentQueue, agentQueue), Layer.succeed(T3, t3)),
    ),
  );
}

export function featuresOf(db: RunsDb, agentQueue: Queue, t3: T3Client, models?: ModelsEnv): Features {
  const services = Effect.gen(function* services() {
    return {
      chats: yield* ChatsService,
      waits: yield* WaitsService,
      waitsController: yield* WaitsController,
      models: yield* ModelsService,
      modelsController: yield* ModelsController,
    };
  });
  return Effect.runSync(services.pipe(Effect.provide(featuresLayer(db, agentQueue, t3, models))));
}
