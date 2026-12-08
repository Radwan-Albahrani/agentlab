// The owner's model settings and the view the agent's instructions were last written from. Token efficiency mode is
// the agent's `token_efficiency` setting (~/.config/agent/settings.json, next to code_index): the rtk hook reads it too.
// The rest (what each kind of work uses, pinned tiers) is a file of the models feature.
import { ModelsView, type ModelSettings } from '@agentlab/core/models';
import { readJson, writeJsonAtomic } from '@agentlab/platform/files';
import { Context, Effect, Layer } from 'effect';
import { agentSettings, readSettings, type SettingsFiles } from './utils/settings.ts';

// The settings files (models: the feature's own; agent: the agent's settings.json) and ~/.config/agent/model-tiers.json
// (the view agent-config renders into the instructions); '' for no file: nothing is read or written there.
export class ModelsFiles extends Context.Service<ModelsFiles, SettingsFiles & { readonly notes: string }>()(
  'agentlab/models/ModelsFiles',
) {}

export class ModelsRepository extends Context.Service<
  ModelsRepository,
  {
    readonly settings: Effect.Effect<ModelSettings>;
    readonly save: (settings: ModelSettings) => Effect.Effect<void>;
    // what the notes were last written from; undefined when nothing is written (no notes file)
    readonly written: Effect.Effect<ModelsView | null | undefined>;
    readonly write: (view: ModelsView) => Effect.Effect<void>;
  }
>()('agentlab/models/ModelsRepository', {
  make: Effect.gen(function* make() {
    const files = yield* ModelsFiles;
    return {
      settings: Effect.sync(() => readSettings(files)),
      save: (settings) =>
        Effect.sync(() => {
          if (files.models) writeJsonAtomic(files.models, settings);
          if (files.agent) {
            writeJsonAtomic(files.agent, { ...agentSettings(files.agent), token_efficiency: settings.enabled });
          }
        }),
      written: Effect.sync(() => (files.notes ? (readJson(files.notes, ModelsView) ?? null) : undefined)),
      write: (view) =>
        Effect.sync(() => {
          if (files.notes) writeJsonAtomic(files.notes, view);
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
