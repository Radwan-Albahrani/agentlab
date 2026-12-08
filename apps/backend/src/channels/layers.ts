// The features as Effect services, built once from what main opened: channels.db and the runtime. The rest of the app
// reaches them through the shapes this gives.
import { Effect, Layer, type Context } from 'effect';
import {
  ChannelsController,
  ChannelsRuntime,
  ChannelsService,
  type Runtime,
} from '../features/channels/channels/index.ts';
import { ChannelsDatabase, type ChannelsDb } from './utils/db.ts';

export interface Features {
  service: Context.Service.Shape<typeof ChannelsService>;
  controller: Context.Service.Shape<typeof ChannelsController>;
}

// The one place the layers are provided.
export function featuresOf(db: ChannelsDb, runtime: Runtime): Features {
  const services = Effect.gen(function* services() {
    return { service: yield* ChannelsService, controller: yield* ChannelsController };
  });
  const layer = Layer.mergeAll(ChannelsService.layer, ChannelsController.layer).pipe(
    Layer.provide(Layer.mergeAll(Layer.succeed(ChannelsDatabase, db), Layer.succeed(ChannelsRuntime, runtime))),
  );
  return Effect.runSync(services.pipe(Effect.provide(layer)));
}
