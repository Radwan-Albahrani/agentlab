// What the page shows: each item is 'show', 'present' (hidden while presenting) or 'hide'; hidden things are never sent.
import type { ClusterJson } from '@agentlab/platform/cluster';
import { Context, Effect, Layer } from 'effect';
import { UnknownSetting } from './errors.ts';
import { DisplayRepository } from './repository.ts';
import { items, MODES, type Display, type Mode } from '../../hub/utils/display.ts';

export interface DisplayApi {
  load(): Display;
  setMode(c: ClusterJson, key: string, value: unknown): Effect.Effect<void, UnknownSetting>;
  setPresenting(on: boolean): void;
}

const isMode = (value: unknown): value is Mode => MODES.some((m) => m === value);

export class DisplayService extends Context.Service<DisplayService, DisplayApi>()('hub/DisplayService') {
  static readonly layer = Layer.effect(
    DisplayService,
    Effect.gen(function* display() {
      const repo = yield* DisplayRepository;
      return {
        load: () => ({ presenting: repo.presenting(), items: repo.modes() }),
        setMode: (c, key, value) =>
          Effect.gen(function* setMode() {
            if (!isMode(value) || !items(c).some((i) => i.key === key)) {
              return yield* new UnknownSetting({ message: 'Unknown setting.' });
            }
            repo.setMode(key, value);
          }),
        setPresenting: (on) => {
          repo.setPresenting(on);
        },
      };
    }),
  );
}
