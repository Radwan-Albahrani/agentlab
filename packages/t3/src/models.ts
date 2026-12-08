// Which model a new chat runs on, as `t3 thread start` flags: T3's default model, or a tier (tiers.ts) at a relative
// effort. A chat can switch models only within its provider, so everything resolves on the default's provider instance.
import { levelOf, type Chosen, type Effort, type Resolved, type Tier } from '@agentlab/core/models';
import { isRecord } from '@agentlab/platform/utils/json';
import { settings, type Json } from './runtime.ts';

export type Model =
  { kind: 'default'; effort?: Effort | undefined } | { kind: 'tier'; tier: Tier; effort?: Effort | undefined };

export function defaultSelection(userdata: string): Json | undefined {
  const s = settings(userdata)['defaultModelSelection'];
  return isRecord(s) ? s : undefined;
}

export function chosenFor(resolved: Resolved | undefined, model: Model): Chosen | undefined {
  if (!resolved) return undefined;
  return (model.kind === 'default' ? resolved.default : resolved.tiers[model.tier]) ?? undefined;
}

// `t3 thread start` flags for a model: a tier always names its model; the default one only when an effort is asked for
// (else T3's own defaults); none when T3 reports no model.
export function modelArgs(resolved: Resolved | undefined, model: Model): string[] {
  const picked = chosenFor(resolved, model);
  if (!resolved || !picked) return [];
  const level = levelOf(picked, model.effort);
  if (model.kind === 'default' && !level) return [];
  return [
    '--provider',
    resolved.instance,
    '--model',
    picked.model,
    ...(level && picked.effort ? ['--option', `${picked.effort.option}=${level}`] : []),
  ];
}

// The model id a chat on this model runs ('' when T3 reports none).
export function modelId(resolved: Resolved | undefined, model: Model): string {
  return chosenFor(resolved, model)?.model ?? '';
}
