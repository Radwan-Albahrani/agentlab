// The owner's model settings from their two files: the feature's own and the agent's settings.json, where Token
// efficiency mode is `token_efficiency` (next to code_index; the rtk hook reads it too).
import { DEFAULT_SETTINGS, ModelSettings } from '@agentlab/core/models';
import { readJson, readJsonLoose } from '@agentlab/platform/files';
import { isRecord } from '@agentlab/platform/utils/json';

export interface SettingsFiles {
  readonly models: string;
  readonly agent: string;
}

export function agentSettings(path: string): Record<string, unknown> {
  const read = path ? readJsonLoose(path) : undefined;
  return isRecord(read) ? read : {};
}

// The settings as saved; the defaults (Token efficiency mode on) for an agent that has none yet.
export function readSettings(files: SettingsFiles): ModelSettings {
  const own = (files.models && readJson(files.models, ModelSettings)) || DEFAULT_SETTINGS;
  return { ...own, enabled: agentSettings(files.agent)['token_efficiency'] !== false };
}
