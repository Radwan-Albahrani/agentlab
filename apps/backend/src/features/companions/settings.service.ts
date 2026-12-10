// The companion's settings: kept in companion.db's settings table, each read through the settings rule (its refused
// entries left out, else the field's default). settings.json is written as their copy after every change; a change
// someone else wrote there (the hub's page, the host for the agent) is taken in as a change of its own.
import type { Field } from '@agentlab/platform/companion';
import { normalise } from '@agentlab/platform/companion/settings-rule';
import { Context, Effect, Layer } from 'effect';
import { set } from 'evlog/effect';
import { join } from 'node:path';
import { wide } from '@agentlab/platform/log/wide';
import { UnknownCompanionSetting } from './errors.ts';
import { CompanionsSettingsRepository } from './settings.repository.ts';
import { changedIn, mtimeOf, readMirror, writeMirror, type FileChange, type Seen } from './utils/mirror.ts';

export interface SettingsOptions {
  dir: string; // the companion's data folder, where settings.json is
  schema: readonly Field[];
}

export const FROM_FILE = 'settings.json'; // who a change taken in from the file was by

export class CompanionsSettingsService extends Context.Service<
  CompanionsSettingsService,
  {
    readonly value: (key: string) => Effect.Effect<unknown, UnknownCompanionSetting>;
    readonly set: (values: Readonly<Record<string, unknown>>, by: string) => Effect.Effect<void>;
  }
>()('agentlab/companions/CompanionsSettingsService') {
  static make(opts: SettingsOptions) {
    return Effect.gen(function* make() {
      const repo = yield* CompanionsSettingsRepository;
      const path = join(opts.dir, 'settings.json');
      let values = (yield* repo.all).values;
      let seen: Seen | null = null; // settings.json as the companion last wrote or read it

      const mirror = Effect.sync(() => {
        seen = writeMirror(path, values);
      });

      const patch = (changes: Readonly<Record<string, unknown>>, by: string, removed: readonly string[] = []) =>
        Effect.gen(function* patched() {
          const version = yield* repo.patch(changes, by, removed);
          values = (yield* repo.all).values;
          return version;
        });

      const takeIn = ({ changes, removed }: FileChange) =>
        Effect.gen(function* takenIn() {
          const version = yield* patch(changes, FROM_FILE, removed);
          yield* set({ settings: { version } });
        }).pipe(
          wide('companion.settings.adopt', {
            settings: { keys: Object.keys(changes).sort(), removed: [...removed].sort(), by: FROM_FILE },
          }),
        );

      // A settings.json someone else wrote (the whole file): what differs becomes a change by FROM_FILE.
      const adopt = Effect.suspend(() => {
        const mtime = mtimeOf(path);
        if (mtime === null || mtime === seen?.mtimeMs) return Effect.void;
        const read = readMirror(path);
        if (!read) return Effect.void;
        seen = read[0];
        const change = changedIn(read[1], values);
        return Object.keys(change.changes).length || change.removed.length ? takeIn(change) : Effect.void;
      });

      const value = (key: string) =>
        Effect.gen(function* read() {
          yield* adopt;
          const field = opts.schema.find((f) => f.key === key);
          if (!field) return yield* new UnknownCompanionSetting({ key });
          return normalise(field, key in values ? values[key] : field.default)[0];
        });

      const write = (changes: Readonly<Record<string, unknown>>, by: string) =>
        Object.keys(changes).length
          ? Effect.gen(function* written() {
              yield* adopt;
              const version = yield* patch(changes, by);
              yield* mirror;
              yield* set({ settings: { version } });
            }).pipe(wide('companion.settings.set', { settings: { keys: Object.keys(changes).sort(), by } }))
          : Effect.void;

      yield* adopt;
      if (mtimeOf(path) === null) yield* mirror;
      return { value, set: write };
    });
  }

  static layer(opts: SettingsOptions): Layer.Layer<CompanionsSettingsService, never, CompanionsSettingsRepository> {
    return Layer.effect(this, this.make(opts));
  }
}
