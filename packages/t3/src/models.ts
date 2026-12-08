// Which model a new chat runs on, as `t3 thread start` flags, from T3's own settings: its default model, its quick
// text model, Sonnet beside a Claude default, or a review ladder's pick.
import { EFFORT_OPTION } from '@agentlab/core/bridge';
import type { Models } from '@agentlab/platform/review/brief';
import type { Pick } from '@agentlab/platform/review/triage';
import { asScalarString as str, isRecord } from '@agentlab/platform/utils/json';
import { manifest, settings, type Json } from './runtime.ts';

const SONNET = 'claude-sonnet-5-5'; // a companion's standard model

// The models a review's children run on, by ladder tier.
export const REVIEW_MODELS: Models = { haiku: 'claude-haiku-5-5', sonnet: SONNET, opus: 'claude-opus-5-5' };

// The model a chat starts on: T3's default; its quick model at low effort (`fast`); Sonnet beside a Claude default
// (`standard`), at an effort when given; the default at an effort (`default`); or a review ladder's pick.
export type Model =
  | { kind: 'default'; effort?: string | undefined }
  | { kind: 'fast' }
  | { kind: 'standard'; effort?: string | undefined }
  | { kind: 'pick'; pick: Pick };

export function defaultSelection(userdata: string): Json | undefined {
  const s = settings(userdata)['defaultModelSelection'];
  return isRecord(s) ? s : undefined;
}

// T3's quick text model when it runs on the default model's provider and is another model (a chat can switch models
// within its provider only).
export function fastModel(userdata: string): Json | undefined {
  const s = settings(userdata);
  const def = isRecord(s['defaultModelSelection']) ? s['defaultModelSelection'] : {};
  const fast = isRecord(s['textGenerationModelSelection']) ? s['textGenerationModelSelection'] : {};
  const same = str(fast['instanceId']) !== '' && fast['instanceId'] === def['instanceId'];
  return same && str(fast['model']) && fast['model'] !== def['model'] ? fast : undefined;
}

function driverOf(userdata: string, instance: string): string {
  const instances = settings(userdata)['providerInstances'];
  const one = isRecord(instances) && isRecord(instances[instance]) ? instances[instance] : {};
  return str(one['driver']) || instance;
}

// Flags for a reasoning effort on a provider instance: its driver's own option; [] when it has none.
function effortArgs(userdata: string, instance: string, effort: string | undefined): string[] {
  const option = EFFORT_OPTION[driverOf(userdata, instance)];
  return option && effort ? ['--option', `${option}=${effort}`] : [];
}

// Flags for the fast model at low effort; [] (the default model) when there is none.
function fastArgs(userdata: string): string[] {
  const fast = fastModel(userdata);
  if (!fast) return [];
  const instance = str(fast['instanceId']);
  return ['--provider', instance, '--model', str(fast['model']), ...effortArgs(userdata, instance, 'low')];
}

// Sonnet on the default model's instance when that runs Claude and is another model; T3 has no setting for it.
export function standardModel(userdata: string): Json | undefined {
  const def = defaultSelection(userdata);
  const instance = str(def?.['instanceId']);
  if (!instance || driverOf(userdata, instance) !== 'claudeAgent' || def?.['model'] === SONNET) return undefined;
  return { instanceId: instance, model: SONNET };
}

// Flags for Sonnet at `effort` (the model's default when none); [] (the default model) when there is no Sonnet to pick.
function standardArgs(userdata: string, effort?: string): string[] {
  const standard = standardModel(userdata);
  if (!standard) return [];
  const instance = str(standard['instanceId']);
  return ['--provider', instance, '--model', SONNET, ...effortArgs(userdata, instance, effort)];
}

// Flags for the default model at `effort`; [] (T3's own defaults) when none is asked for.
function defaultArgs(userdata: string, effort?: string): string[] {
  const def = defaultSelection(userdata);
  const instance = str(def?.['instanceId']);
  const model = str(def?.['model']);
  return instance && model && effort
    ? ['--provider', instance, '--model', model, ...effortArgs(userdata, instance, effort)]
    : [];
}

// Whether the default model runs on Claude: the review ladder's models are Claude's.
export function claudeDefault(userdata: string): boolean {
  const instance = str(defaultSelection(userdata)?.['instanceId']);
  return instance !== '' && driverOf(userdata, instance) === 'claudeAgent';
}

// `t3 thread start` flags for a model.
export function modelArgs(userdata: string, model: Model): string[] {
  switch (model.kind) {
    case 'default':
      return defaultArgs(userdata, model.effort);
    case 'fast':
      return fastArgs(userdata);
    case 'standard':
      return standardArgs(userdata, model.effort);
    case 'pick': {
      const { pick } = model;
      if (pick.model !== 'sonnet') return defaultArgs(userdata, pick.effort);
      const args = standardArgs(userdata, pick.effort);
      return args.length ? args : defaultArgs(userdata, pick.effort); // the default already is Sonnet
    }
  }
}

// The model id a chat on this model runs ('' when T3's settings name none).
export function modelId(userdata: string, model: Model): string {
  if (model.kind === 'fast') return str((fastModel(userdata) ?? defaultSelection(userdata))?.['model']);
  return str(defaultSelection(userdata)?.['model']);
}

// The strongest model on the default model's provider: the first of its current models in T3's model manifest (it
// lists them strongest first), else the default model itself.
export function strongestModel(userdata: string): Json | undefined {
  const def = defaultSelection(userdata);
  const instance = str(def?.['instanceId']);
  if (!instance) return def;
  const m = manifest(userdata);
  const current = isRecord(m['manifest']) ? m['manifest']['currentModels'] : {};
  const list = isRecord(current) ? current[driverOf(userdata, instance)] : undefined;
  const top = Array.isArray(list) ? str(list[0]) : '';
  return top ? { instanceId: instance, model: top } : def;
}
