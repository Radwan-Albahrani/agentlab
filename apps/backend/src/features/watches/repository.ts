// runs.db's watches and the notices waiting for a companion: reads and writes only. The steps of a watch change its rows
// through the machines (utils/store.ts); this is what the routes read and take.
import { Context, Effect, Layer } from 'effect';
import { WatchHost } from './utils/host.ts';
import { allWatches, noticeTaken, waitingNotices, watchRow, type WatchRow } from './utils/store.ts';

export type WaitingNotice = ReturnType<typeof waitingNotices>[number];

export class WatchesRepository extends Context.Service<
  WatchesRepository,
  {
    readonly get: (id: string) => Effect.Effect<WatchRow | undefined>;
    // the newest watches first
    readonly all: (limit?: number) => Effect.Effect<WatchRow[]>;
    // the notices no companion posted yet, oldest first
    readonly waiting: () => Effect.Effect<WaitingNotice[]>;
    // a companion posted it
    readonly taken: (id: string) => Effect.Effect<void>;
  }
>()('agentlab/watches/WatchesRepository', {
  make: Effect.gen(function* make() {
    const d = yield* WatchHost;
    return {
      get: (id) => Effect.sync(() => watchRow(d, id)),
      all: (limit) => Effect.sync(() => allWatches(d, limit)),
      waiting: () => Effect.sync(() => waitingNotices(d)),
      taken: (id) =>
        Effect.sync(() => {
          noticeTaken(d, id);
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
