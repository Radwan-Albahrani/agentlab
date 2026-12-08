// The display table: each changed item's mode, and whether the hub is presenting.
import { eq } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { HubBase } from '../../hub/utils/base.ts';
import type { Mode } from '../../hub/utils/display.ts';
import { display, displayState } from './schema.ts';

export interface DisplayStore {
  modes(): Record<string, Mode>;
  setMode(key: string, mode: Mode): void;
  presenting(): boolean;
  setPresenting(on: boolean): void;
}

export class DisplayRepository extends Context.Service<DisplayRepository, DisplayStore>()('hub/DisplayRepository') {
  static readonly layer = Layer.effect(
    DisplayRepository,
    Effect.map(HubBase, ({ db }) => ({
      modes: () =>
        Object.fromEntries(
          db
            .select()
            .from(display)
            .all()
            .map((r) => [r.key, r.mode]),
        ),
      setMode: (key, mode) => {
        db.insert(display).values({ key, mode }).onConflictDoUpdate({ target: display.key, set: { mode } }).run();
      },
      presenting: () => db.select().from(displayState).where(eq(displayState.id, 1)).get()?.presenting ?? false,
      setPresenting: (on) => {
        db.insert(displayState)
          .values({ id: 1, presenting: on })
          .onConflictDoUpdate({ target: displayState.id, set: { presenting: on } })
          .run();
      },
    })),
  );
}
